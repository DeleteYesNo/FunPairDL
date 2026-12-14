// FunPairDL Content Script for EroScripts (discuss.eroscripts.com)
// Parses posts to extract video + funscript links
// Supports: single-video posts AND multi-video collection posts

// ─── Host gate (audit [2]) ───
// content.js is injected profile-wide in the embedded browser, so it executes
// in every tab (pixeldrain, gofile, mega.nz, the hidden MEGA login page, ...).
// All active behaviour — observers, timers, the relogin poll — must only run
// on EroScripts itself. Pure helper functions stay defined unconditionally so
// tests (tests/content_js_test.mjs) can exercise them; the bootstrap at the
// bottom of the file checks this gate before registering anything. An empty /
// missing hostname (test-harness stubs) is allowed through.
function _funpairdlHostAllowed() {
  try {
    const host = (typeof location !== "undefined" && location.hostname)
      ? String(location.hostname).toLowerCase() : "";
    if (!host) return true;
    return host === "eroscripts.com" || host.endsWith(".eroscripts.com");
  } catch (e) { return true; }
}

// Escape a value for interpolation into an HTML attribute (double quotes
// included — a quote in a filename/URL must not truncate the attribute, or
// dataset reads would send wrong filename/URL mappings to the backend;
// audit [2e]). Safe for text content too.
function escapeAttr(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/"/g, "&quot;")
    .replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Video source priority (lower = higher priority)
const VIDEO_PRIORITY = {
  // File hosters
  "pixeldrain.com": 1,
  "mega.nz": 2,
  "mega.co.nz": 2,
  "gofile.io": 3,
  // Video sites (yt-dlp supported)
  "rule34video.com": 4,
  "pimpbunny.com": 4,
  "rule34.xxx": 4,
  "iwara.tv": 5,
  "iwara.ai": 5,
  "hanime1.me": 6,
  "bilibili.com": 7,
  "b23.tv": 7,
  // HMV-specific sites
  "hmvmania.com": 7,
  "socigames.com": 7,
  // Booru animation posts (webm + mp4 transcodes via JSON API)
  "e621.net": 7,
  "e926.net": 7,
  "r-34.xyz": 7,
  "rule34.xyz": 7,
  // Own providers: JOI HLS streams, hentai episodes, free creator posts
  "the-joi-database.com": 7,
  "watchhentai.net": 7,
  "fanbox.cc": 7,
  "pmvhaven.com": 7,
  "faptap.net": 7,
  // Anonymous file host (token API; plain ranged file)
  "filester.gg": 3,
  // Bunkr file pages (signed file link); every bunkr domain matches
  "bunkr": 3,
  "filester.me": 3,
  // File host: single files and folders (a folder is a pack)
  "mediafire.com": 3,
  // Google Drive: shared files and folders (a folder is a pack)
  "drive.google.com": 3,
  // File host whose link the page builds (read in the embedded browser)
  "vik1ngfile.site": 3,
  "vikingfile.com": 3,
  // Adult video sites (yt-dlp supported)
  "pornhub.com": 8,
  "xvideos.com": 8,
  "xnxx.com": 8,
  "xhamster.com": 8,
  "spankbang.com": 8,
  "eporner.com": 8,
  "redtube.com": 8,
  "youporn.com": 8,
  "tube8.com": 8,
  "tnaflix.com": 8,
  // General video sites
  "youtube.com": 9,
  "youtu.be": 9,
  "dailymotion.com": 9,
  "vimeo.com": 9,
  "streamable.com": 9,
  "twitter.com": 10,
  "x.com": 10,
};
const VIDEO_DOMAINS = Object.keys(VIDEO_PRIORITY);

// Known multi-axis suffixes (matches erodeck AXIS_SUFFIX_RE)
const AXIS_SUFFIXES = [
  "twist", "surge", "sway", "roll", "pitch", "vibe", "vibration", "vib",
  "pump", "stroke", "suck", "valve", "lube",
  "L0", "L1", "L2", "L3", "R0", "R1", "R2", "V0", "V1", "V2", "A0", "A1", "A2",
  // Nipple-toy channels (UFO TW / ESP32 players)
  "Lnip", "Rnip",
];
const AXIS_SUFFIX_SET = new Set(AXIS_SUFFIXES.map((s) => s.toLowerCase()));
// Spellings of the main (stroke) axis — shown as "main", never as an axis tag.
const AXIS_MAIN_ALIASES = new Set(["l0", "stroke"]);

// ─── Utility functions ───

function isNonVideoPath(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace("www.", "");
    const path = u.pathname.toLowerCase();
    // Twitter/X: only a /status/<id> tweet can embed a video. A bare profile
    // link (x.com/SomeArtist) is just an author credit — counting it as a
    // "video" makes its section look like a video section and wrongly trips
    // collection mode, splitting a single post into per-heading folders.
    if ((host === "x.com" || host === "twitter.com" ||
         host.endsWith(".x.com") || host.endsWith(".twitter.com")) &&
        !path.includes("/status/")) {
      return true;
    }
    // pixivFANBOX: only a /posts/<id> page carries files; the creator's
    // front page is a credit link like an X profile.
    if ((host === "fanbox.cc" || host.endsWith(".fanbox.cc")) && !path.includes("/posts/") &&
        host !== "downloads.fanbox.cc") {
      return true;
    }
    return /^\/(members|users|channels?|models?|pornstars?|profile|account)\b/.test(path);
  } catch (e) { return false; }
}

function isBundleUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const path = u.pathname;
    if (host.includes("pixeldrain.com") && /^\/(l|d)\//.test(path)) return true;
    if ((host.includes("mega.nz") || host.includes("mega.co.nz")) && path.includes("/folder/")) return true;
    if (host.includes("gofile.io") && /^\/d\//.test(path)) return true;
    if (host.includes("mediafire.com") && path.includes("/folder/")) return true;
    if (host === "drive.google.com" && /\/drive\/(u\/\d+\/)?folders\//.test(path)) return true;
  } catch (e) {}
  return false;
}

// Headings like "🎥 Video Link", "Video", "Video Download" mark the section
// that holds THE video — even when it lives on a host we don't recognize (an
// artist's own site like artist-example.com, a niche host). The emoji renders as an
// <img>, so only the text ("Video Link") survives in textContent.
const VIDEO_LINK_HEADING_RE = /\bvideo\b/i;

// Hosts that appear *near* a video link but are never the video itself: the
// forum's own infra, author-support, socials, and the ad/affiliate networks
// EroScripts injects. Used to filter unknown-host candidates so we don't offer
// a Patreon/Discord/ad link as a video.
const NON_VIDEO_HOSTS = [
  "eroscripts.com", "discourse.org",
  "patreon.com", "fantia.jp", "subscribestar", "ko-fi.com", "boosty.to",
  "discord.gg", "discord.com", "t.me", "telegram.",
  "linktr.ee",
  // ad / affiliate networks seen in EroScripts posts
  "feeliate.com", "experiencesexonline.com", "synsual.me",
  "ayvasoftware.io", "funosr.com", "funsr.com", "yourhobbiescustomized.com",
  "uptimerobot.com",
  // stores, extensions and comics linked beside the video, never the video
  "chromewebstore.google.com", "chrome.google.com", "addons.mozilla.org",
  "aliexpress.", "amazon.", "thehandy.com", "allporncomic.com",
  // a player's demo clip linked beside the script (one was filed as a
  // work's video)
  "tandemplayer.com",
  // an ad network's "AI sex toys" clip placed beside the video link
  "syncbot.com",
];

// A heading that is literally a video filename ("Work_longer.mp4") — how a
// file host's onebox card titles itself when a commenter posts a longer or
// upscaled cut. Its link is the video even though the host is unknown.
const VIDEO_FILE_HEADING_RE = /\.(mp4|mkv|webm|mov|avi|m4v|wmv)\s*$/i;

function _isVideoLinkHeadingText(text) {
  const t = (text || "").trim();
  return VIDEO_LINK_HEADING_RE.test(t) || VIDEO_FILE_HEADING_RE.test(t);
}

// A work name taken from a heading, or "" when the heading is a generic
// label ("Video link", "Downloads") rather than the work's name. A trailing
// video extension is dropped so "Work_longer.mp4" names a folder
// "Work_longer".
function _cleanWorkName(text) {
  const t = (text || "").trim().replace(VIDEO_FILE_HEADING_RE, "").trim();
  if (!t || _isGenericSectionName(t) || VIDEO_LINK_HEADING_RE.test(t)) return "";
  return t;
}

// Name of the work a video link belongs to: its owning heading — the last
// heading before the link, or the onebox <h3> that wraps the link itself.
function _workNameFromHeading(cookedEl, url) {
  let link = null;
  try {
    for (const a of cookedEl.querySelectorAll("a[href]")) {
      if (a.getAttribute("href") !== url) continue;
      // A onebox card links its URL twice: a small source link at the top
      // and the <h3> title. The title IS the work name — take it directly
      // rather than the heading that happens to precede the source link
      // (that is the previous work's).
      const inHeading = a.closest("h1,h2,h3,h4,h5,h6");
      if (inHeading) return _cleanWorkName(inHeading.textContent);
      if (!link) link = a;
    }
  } catch (e) { return ""; }
  if (!link) return "";
  const headings = cookedEl.querySelectorAll("h1,h2,h3,h4,h5,h6");
  for (let i = headings.length - 1; i >= 0; i--) {
    if (headings[i].compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING) {
      return _cleanWorkName(headings[i].textContent);
    }
  }
  return "";
}

// Whether an UNKNOWN-host link may be offered as a video candidate: a real
// off-site page (http[s]), not forum/social/ad infra, not a profile/members
// path, and not itself a script or downloadable asset. yt-dlp's generic
// extractor resolves it from there; the user still confirms the pick in the
// panel, so a stray false positive is harmless.
function _isOfferableVideoHost(href) {
  let u;
  try { u = new URL(href); } catch (e) { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase().replace("www.", "");
  if (VIDEO_DOMAINS.some((d) => host.includes(d))) return false;  // known host: handled elsewhere
  if (NON_VIDEO_HOSTS.some((d) => host.includes(d))) return false;
  if (isNonVideoPath(href)) return false;
  if (/\.(funscript|zip|rar|7z|png|jpe?g|gif|webp|svg|css|js|avif|mp3)$/i.test(u.pathname)) return false;
  return true;
}

// Collect links sitting under a "Video Link"-type heading that live on a host
// we don't recognize. They're almost always the real video — they're under an
// explicit video heading, not in the signature/ad area — so offer them as
// low-priority candidates (every known host outranks them).
function _extractHeadingScopedVideos(containerEl, isOP) {
  const out = [];
  let headings, links;
  try { headings = Array.from(containerEl.querySelectorAll("h1,h2,h3,h4,h5,h6")); }
  catch (e) { return out; }
  if (!headings.length || !headings.some((h) => _isVideoLinkHeadingText(h.textContent))) {
    return out;
  }
  try { links = Array.from(containerEl.querySelectorAll("a[href]")); }
  catch (e) { return out; }
  for (const a of links) {
    const href = a.getAttribute("href");
    if (!href || !_isOfferableVideoHost(href)) continue;
    // Owner heading = the last heading that precedes this link in the
    // document. Scan in reverse and stop at the first hit (audit [2a] —
    // the forward scan paid O(headings) compareDocumentPosition per link).
    let owner = null;
    for (let i = headings.length - 1; i >= 0; i--) {
      if (headings[i].compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING) {
        owner = headings[i];
        break;
      }
    }
    if (!owner || !_isVideoLinkHeadingText(owner.textContent)) continue;
    let label = "Link";
    try { label = new URL(href).hostname.replace("www.", ""); } catch (e) {}
    out.push({
      url: href,
      priority: isOP ? 11 : 11.5,   // below every VIDEO_PRIORITY entry
      source: isOP ? "OP" : "comment",
      label,
      isBundle: isBundleUrl(href),
      unknownHost: true,
    });
  }
  return out;
}

function getVideoPriority(url, isFromComment) {
  try {
    const host = new URL(url).hostname.toLowerCase().replace("www.", "");
    for (const [domain, priority] of Object.entries(VIDEO_PRIORITY)) {
      if (host.includes(domain)) return isFromComment ? priority + 0.5 : priority;
    }
  } catch (e) {}
  return isFromComment ? 3.5 : 3;
}

function getVideoLabel(url) {
  try {
    const host = new URL(url).hostname.toLowerCase().replace("www.", "");
    if (host.includes("pixeldrain")) return "Pixeldrain";
    if (host.includes("mega")) return "MEGA";
    if (host.includes("gofile")) return "GoFile";
    if (host.includes("rule34video")) return "Rule34Video";
    if (host === "pimpbunny.com") return "PimpBunny";
    if (/(^|\.)bunkrr?\.[a-z]+$/.test(host)) return "Bunkr";
    if (host === "rule34.xyz") return "Rule34.XYZ";
    if (host.includes("rule34")) return "Rule34";
    if (host.includes("iwara")) return "Iwara";
    if (host.includes("hanime")) return "Hanime1";
    if (host.includes("hmvmania")) return "HMV Mania";
    if (host.includes("socigames")) return "SociGames";
    if (host.includes("e621") || host.includes("e926")) return "e621";
    if (host === "r-34.xyz") return "R-34.XYZ";
    if (host.includes("the-joi-database")) return "The JOI Database";
    if (host.includes("watchhentai")) return "WatchHentai";
    if (host.includes("fanbox.cc")) return "pixivFANBOX";
    if (host.includes("pmvhaven")) return "PMVHaven";
    if (host.includes("faptap")) return "Faptap";
    if (host.includes("filester")) return "filester";
    if (host.includes("mediafire")) return "MediaFire";
    if (host.includes("drive.google.com")) return "Google Drive";
    if (host.includes("vik1ngfile") || host.includes("vikingfile")) return "ViKiNG FiLE";
    if (host.includes("pornhub")) return "PornHub";
    if (host.includes("xvideos")) return "XVideos";
    if (host.includes("xnxx")) return "XNXX";
    if (host.includes("xhamster")) return "xHamster";
    if (host.includes("spankbang")) return "SpankBang";
    if (host.includes("eporner")) return "ePorner";
    if (host.includes("redtube")) return "RedTube";
    if (host.includes("youporn")) return "YouPorn";
    if (host.includes("youtube") || host.includes("youtu.be")) return "YouTube";
    if (host.includes("dailymotion")) return "Dailymotion";
    if (host.includes("vimeo")) return "Vimeo";
    if (host.includes("twitter") || host.includes("x.com")) return "Twitter/X";
    // Fallback: extract domain name and capitalize
    const parts = host.split(".");
    return parts.length >= 2 ? parts[parts.length - 2].charAt(0).toUpperCase() + parts[parts.length - 2].slice(1) : host;
  } catch (e) { return "Direct"; }
}

// Mirrors the backend's _parse_axis: scan the dot-components before
// ".funscript" right→left for a known axis ("X.raw.pitch" → pitch,
// "X.L0.max" → main). Any other word (".raw", ".final", ".suckManual") is
// part of the name, not an axis — the backend files such a script as the
// main (L0) script, so the panel must say "main" too. The old "any
// .word.funscript is an axis" fallback labelled "Title.raw.funscript" as a
// "raw" axis and left the pair with no main script in the UI.
function detectAxis(filename) {
  const stem = (filename || "").trim().replace(/\.funscript$/i, "");
  const parts = stem.split(".");
  for (let i = parts.length - 1; i >= 1; i--) {
    // ".twist(1)": a browser's numbering of a second download is no part
    // of the axis name.
    const p = parts[i].trim().replace(/\s*\(\d+\)$/, "").toLowerCase();
    if (!AXIS_SUFFIX_SET.has(p)) continue;
    return AXIS_MAIN_ALIASES.has(p) ? "main" : p;
  }
  // A word axis with a qualifier glued on (".suckManual", ".twist_v2") is
  // still that axis — the backend files it under the axis, keeping the
  // full component as the suffix. Shown with the scripter's own spelling.
  for (let i = parts.length - 1; i >= 1; i--) {
    const axis = _axisFromPrefixed(parts[i].trim());
    if (axis) return axis;
  }
  return "main";
}

// "suckManual" → "suckManual" (an axis label), "rolling" → "" (not one): a
// known word axis (3+ letters, not the L0/R1 codes) followed by a qualifier
// starting with an uppercase letter, digit or separator.
function _axisFromPrefixed(part) {
  const low = part.toLowerCase();
  for (const word of AXIS_SUFFIX_SET) {
    if (word.length < 3 || !/^[a-z]+$/.test(word)) continue;
    if (low.length > word.length && low.startsWith(word)) {
      const rest = part.slice(word.length);
      if (/^[A-Z0-9_\- ]/.test(rest)) return AXIS_MAIN_ALIASES.has(word) ? "main" : part;
    }
  }
  return "";
}

/**
 * Detect the script author from DOM context around a funscript link.
 * Walks backwards from the link through preceding siblings to find the
 * nearest @mention or "AuthorName:" text. Works even when multiple authors
 * share the same <p> element.
 */
function detectScriptAuthor(scriptLink) {
  // Navigate to container level (browsers may restructure nested <a> tags)
  let targetEl = scriptLink;
  const container = scriptLink.closest("a.funscript-link-container");
  if (container) targetEl = container;

  const p = targetEl.closest("p");
  if (!p) return null;

  // Walk backwards through preceding siblings within the <p>
  let node = targetEl.previousSibling;
  while (node) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (node.classList?.contains("mention"))
        return node.textContent.trim().replace(/^@/, "");
    }
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent.trim();
      if (text) {
        // Match "AuthorName:" — only alphanumeric+underscore+hyphen, no spaces
        const match = text.match(/^([A-Za-z0-9_\-]{2,30})\s*[:：]/);
        if (match) return match[1].trim();
      }
    }
    node = node.previousSibling;
  }

  return null;
}

function getTopicTitle() {
  const titleEl = document.querySelector("#topic-title .fancy-title");
  if (titleEl) return titleEl.textContent.trim();
  const h1 = document.querySelector("h1");
  if (h1) return h1.textContent.trim();
  return document.title.replace(" - Scripts / Free Scripts - EroScripts", "").trim();
}

// Seconds → "m:ss" / "h:mm:ss"; "" when unknown.
function formatDuration(sec) {
  const s = Math.round(Number(sec) || 0);
  if (s <= 0) return "";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`
    : `${m}:${String(r).padStart(2, "0")}`;
}

// Why a script sits with a video (see plan_bundle_split's basis): label +
// colour. Green = certain, blue = inferred, orange = a positional guess.
const _BASIS_LABEL = {
  plan: ["手動", "#2e9e6a"],
  name: ["名稱", "#2e9e6a"],
  link: ["腳本註記", "#2e9e6a"],
  tokens: ["關鍵字/tags", "#4a90d9"],
  length: ["長度相同", "#2e9e6a"],
  duration: ["時長", "#4a90d9"],
  order: ["順序(猜測)", "#c2842a"],
  none: ["未配對", "#666"],
};
const _BASIS_RANK = { none: 0, order: 1, duration: 2, tokens: 3, length: 4, link: 4, name: 5, plan: 6 };

function _basisTagHTML(basis) {
  const e = _BASIS_LABEL[basis];
  if (!e) return "";
  return `<span class="funpairdl-tag-basis" style="background:${e[1]}" title="這組配對的依據">${e[0]}</span>`;
}

// The weakest basis among a group's scripts is the group's.
function _weakestBasis(list) {
  let best = "";
  for (const b of list || []) {
    if (!b) continue;
    if (!best || (_BASIS_RANK[b] ?? 0) < (_BASIS_RANK[best] ?? 0)) best = b;
  }
  return best;
}

function formatSize(bytes) {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// A Discourse funscript-attachment anchor renders as
//   "<download-glyph>sample-rope-demo-work.funscript (27.2 KB)"
// so the raw textContent carries a leading icon char and a trailing
// human-readable size. Both must be stripped or they end up baked into
// the filename (and the work title), e.g. the junk folder
// "sample-rope-demo-work.funscript_ (27.2 KB)". Reduce to the real name.
function cleanScriptName(raw, fullUrl) {
  let t = (raw || "").trim();
  // Trailing size annotation: " (27.2 KB)", "(1.3 MB)", " ( 800 B )"
  t = t.replace(/\s*\(\s*\d+(?:\.\d+)?\s*[KMGT]?B\s*\)\s*$/i, "").trim();
  // Leading non-filename glyphs (download icons, arrows, stray "?")
  t = t.replace(/^[^\p{L}\p{N}\[\(（【]+/u, "");
  // Drop any trailing junk after the script extension
  const m = t.match(/\.(?:fun|sync)script/i);
  if (m) t = t.slice(0, m.index + m[0].length);
  t = t.trim();
  return t || (fullUrl.split("/").pop() || "");
}

// ─── What the poster wrote around a link ───
//
// "DMM link (to buy): <link>", "<link> (syncs much better imo)", or a line
// "Soft version:" right above the link — the words a poster puts next to a
// link are often the only thing telling two versions apart. Shown under the
// row; a bare host or container word ("Video:", "Mega") says nothing and is
// dropped.
const _NOTE_MAX = 120;

// Pure: a note candidate cleaned up, or "" when it says nothing (an
// attachment's "(27.2 KB)", a bare "Thanks").
const _NOTE_SIZE_RE = /\(?\s*\d+(?:[.,]\d+)?\s*[KMGT]i?B\b\s*\)?/gi;
const _NOTE_CHATTER_RE = /^(thanks?( you)?|thx|ty|enjoy|here( you go)?|links?|download|dl|source)[!. ]*$/i;
function _cleanLinkNote(text) {
  let t = String(text || "").replace(/https?:\/\/\S+/g, " ").replace(_NOTE_SIZE_RE, " ")
    .replace(/\s+/g, " ").trim();
  t = t.replace(/^[\s:：\-–—|,;/•·→>]+/, "").replace(/[\s:：\-–—|,;/•·→<]+$/, "").trim();
  if (/^\(.*\)$/.test(t)) t = t.slice(1, -1).trim();
  if (t.length < 3 || !/[\p{L}\p{N}]/u.test(t)) return "";
  if (_isGenericSectionName(t) || _NOTE_CHATTER_RE.test(t)) return "";
  if (t.length > _NOTE_MAX) t = t.slice(0, _NOTE_MAX - 1).trimEnd() + "…";
  return t;
}

function _isLineBreakNode(n) {
  if (!n || n.nodeType !== 1) return false;
  if (n.tagName === "BR" || n.tagName === "A") return true;
  return !!(n.querySelector && n.querySelector("a[href], br"));
}

// Text of the same line as `top` (a child of its block) on one side, up to
// the next <br> or link.
function _lineText(top, dir) {
  let out = "";
  let n = dir < 0 ? top.previousSibling : top.nextSibling;
  while (n && !_isLineBreakNode(n)) {
    const t = n.textContent || "";
    out = dir < 0 ? t + out : out + t;
    n = dir < 0 ? n.previousSibling : n.nextSibling;
  }
  return { text: out, stop: n };
}

function _linkNote(linkEl) {
  try {
    const block = linkEl.closest("p, li, td, th");
    if (!block) return "";
    let top = linkEl;
    while (top.parentNode && top.parentNode !== block) top = top.parentNode;
    const before = _lineText(top, -1);
    const after = _lineText(top, 1);
    let note = _cleanLinkNote(`${before.text} ${after.text}`);
    if (note) return note;
    // The link has its line to itself: a short "…:" line right above it,
    // in the same paragraph (after a <br>) or as the paragraph before.
    let above = "";
    if (before.stop && before.stop.nodeType === 1 && before.stop.tagName === "BR") {
      above = _lineText(before.stop, -1).text;
    } else if (!before.stop) {
      const prev = block.previousElementSibling;
      if (prev && /^(P|LI)$/.test(prev.tagName) && !prev.querySelector("a[href]")) {
        above = prev.textContent || "";
      }
    }
    above = above.trim();
    if (above.length <= _NOTE_MAX && /[:：]$/.test(above)) note = _cleanLinkNote(above);
    return note;
  } catch (e) { return ""; }
}

function _excerptHTML(text) {
  return text ? `<div class="funpairdl-group-excerpt" title="${escapeAttr(text)}">“${escapeAttr(text)}”</div>` : "";
}

function _noteHTML(note) {
  return note ? `<span class="funpairdl-note" title="${escapeAttr(note)}">${escapeAttr(note)}</span>` : "";
}

// Opening words of a reply (quotes, code and link texts left out) — shown
// next to a comment group so "#14 @someone" says what the reply is.
const _EXCERPT_MAX = 140;
function _postExcerpt(el) {
  try {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let out = "";
    let tn;
    while ((tn = walker.nextNode()) && out.length < _EXCERPT_MAX * 2) {
      const pe = tn.parentElement;
      if (pe && pe.closest("a, aside, blockquote, code, pre, .lightbox-wrapper, .meta, .onebox")) continue;
      out += " " + (tn.nodeValue || "");
    }
    out = out.replace(/https?:\/\/\S+/g, " ").replace(/\s+/g, " ").trim();
    return out.length > _EXCERPT_MAX ? out.slice(0, _EXCERPT_MAX - 1).trimEnd() + "…" : out;
  } catch (e) { return ""; }
}

// ─── Links the downloader can't fetch, kept for the record ───
//
// A paid / store / membership page next to the free files ("full version on
// Patreon", "DMM link (to buy)") is often the only pointer to the better
// release, and the post may not outlive the library. These are listed in
// the panel and written to the work's funlib.json (`other_links`); nothing
// downloads them.
const OTHER_LINK_HOSTS = [
  "patreon.com", "fanbox.cc", "fantia.jp", "gumroad.com", "ko-fi.com", "subscribestar.com",
  "subscribestar.adult", "boosty.to", "buymeacoffee.com", "itch.io", "dlsite.com", "dmm.co.jp",
  "dmm.com", "store.steampowered.com", "onlyfans.com", "fansly.com", "skeb.jp", "payhip.com",
  "sellfy.com", "ci-en.net",
];

// Pure: the matching OTHER_LINK_HOSTS entry for a URL, or "". A pixivFANBOX
// post (/posts/<id>) is downloadable and not one of these.
function _otherLinkHost(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const hit = OTHER_LINK_HOSTS.find((d) => host === d || host.endsWith("." + d));
    if (!hit) return "";
    if (hit === "fanbox.cc" && u.pathname.includes("/posts/")) return "";
    return hit;
  } catch (e) { return ""; }
}

function extractOtherLinks(containerEl) {
  const out = [];
  containerEl.querySelectorAll("a[href]").forEach((link) => {
    const href = link.getAttribute("href") || "";
    if (!/^https?:\/\//i.test(href) || out.some((o) => o.url === href)) return;
    const host = _otherLinkHost(href);
    if (!host) return;
    const label = (link.textContent || "").replace(/\s+/g, " ").trim();
    out.push({ url: href, host, label: label === href ? "" : label.slice(0, _NOTE_MAX), note: _linkNote(link) });
  });
  return out;
}

// ─── Link extraction (works on any container element) ───

function extractLinksFromElement(containerEl, isOP) {
  const videos = [];
  const scripts = [];
  const setLabels = new Map();  // script url → the label of the set it sits in

  // Video: embedded <video> tags
  containerEl.querySelectorAll("video source[src]").forEach((source) => {
    const src = source.getAttribute("src");
    let host = "";
    try { host = new URL(src, location.href).hostname.toLowerCase(); } catch (e) {}
    if (NON_VIDEO_HOSTS.some((d) => host.includes(d))) return;
    if (src && !src.startsWith("blob:")) {
      videos.push({
        url: src, priority: getVideoPriority(src, !isOP),
        source: isOP ? "OP" : "comment", label: getVideoLabel(src),
        isBundle: isBundleUrl(src),
      });
    }
  });

  // Domains to ignore (not video sources)
  const SKIP_DOMAINS = [
    "eroscripts.com", "discord.gg", "discord.com", "patreon.com",
    "ko-fi.com", "buymeacoffee.com", "paypal.com", "gumroad.com",
    "funscript.org", "github.com", "reddit.com", "wikipedia.org",
    "google.com", "facebook.com", "instagram.com", "amazon.com",
    "theverge.com", "clearview.ai", "proton.me", "shop.funosr.com",
    "yourhobbiescustomized.com",
  ];

  // Video: links to known hosts + unknown external sites (potential yt-dlp sources)
  containerEl.querySelectorAll("a[href]").forEach((link) => {
    const href = link.getAttribute("href");
    if (!href || href.startsWith("blob:") || href.startsWith("#")) return;
    if (href.includes("discuss.eroscripts.com") && !href.includes(".funscript")) return;
    if (href.endsWith(".funscript")) return;
    const airId = _airscriptsShareId(href);
    if (airId) {
      if (!scripts.some((s) => s.url === href)) {
        const fn = _airscriptsFilename(link, airId);
        const axis = detectAxis(fn);
        scripts.push({
          url: href, source: isOP ? "OP" : "comment",
          filename: fn, axis, isMultiAxis: axis !== "main",
          author: detectScriptAuthor(link), note: _linkNote(link),
        });
      }
      return;
    }
    try {
      const u = new URL(href);
      const host = u.hostname.toLowerCase().replace("www.", "");
      const isKnown = VIDEO_DOMAINS.some((d) => host.includes(d));
      if (isKnown && !isNonVideoPath(href)) {
        const metaFn = _linkMetaFilename(href);
        if (_isScriptFilename(metaFn)) {
          // Funscript hosted on a file-locker (pixeldrain/mega/...) — classify
          // as a script with its real filename so it pairs with the video
          // instead of becoming a stray "video" in its own group.
          if (!scripts.some((s) => s.url === href)) {
            const axis = detectAxis(metaFn);
            scripts.push({
              url: href, source: isOP ? "OP" : "comment",
              filename: metaFn, axis, isMultiAxis: axis !== "main",
              author: detectScriptAuthor(link), note: _linkNote(link),
            });
          }
        } else if (!videos.some((v) => v.url === href)) {
          videos.push({
            url: href, priority: getVideoPriority(href, !isOP),
            source: isOP ? "OP" : "comment", label: getVideoLabel(href),
            isBundle: isBundleUrl(href), note: _linkNote(link),
          });
        }
      } else if (!isKnown && !isNonVideoPath(href)
                 && !SKIP_DOMAINS.some((d) => host.includes(d)) && !NON_VIDEO_HOSTS.some((d) => host.includes(d))) {
        // Unknown external link — detect if URL or link text suggests a video page.
        // A known host's profile (pornhub.com/model/<x>/videos, an "actor
        // info" credit) is no video page of an unknown site either.
        const path = u.pathname.toLowerCase();
        // …or IS a video file ("direct link" to host/…_720p.mp4 in a reply).
        const hasVideoPath = /\/(video|watch|view_video|embed|play|clip|videos)/.test(path)
          || /\.(mp4|m4v|mkv|webm|mov)$/.test(path);
        const linkText = (link.textContent || "").toLowerCase();
        const textHintsVideo = /video|watch|stream|movie|porn|hentai|anime/.test(linkText);
        if (hasVideoPath || textHintsVideo) {
          if (!videos.some((v) => v.url === href)) {
            videos.push({
              url: href, priority: isOP ? 15 : 20,
              source: isOP ? "OP" : "comment", label: getVideoLabel(href),
              isBundle: false, note: _linkNote(link),
            });
          }
        }
      }
    } catch (e) {}
  });

  // Video: a known host's URL written as plain text (not linked) — the
  // cooked post keeps "https://www.iwara.tv/video/…" as text when the
  // poster pasted it under a heading.
  {
    const walker = document.createTreeWalker(containerEl, NodeFilter.SHOW_TEXT);
    let tn;
    while ((tn = walker.nextNode())) {
      if (tn.parentElement && tn.parentElement.closest("a, code, pre")) continue;
      for (const m of (tn.nodeValue || "").matchAll(/https?:\/\/[^\s<>"'）)]+/g)) {
        const url = m[0].replace(/[.,;:!?]+$/, "");
        try {
          const host = new URL(url).hostname.toLowerCase().replace("www.", "");
          if (!VIDEO_DOMAINS.some((d) => host.includes(d)) || isNonVideoPath(url)) continue;
          if (videos.some((v) => v.url === url)) continue;
          videos.push({
            url, priority: getVideoPriority(url, !isOP),
            source: isOP ? "OP" : "comment", label: getVideoLabel(url),
            isBundle: isBundleUrl(url),
          });
        } catch (e) {}
      }
    }
  }

  // Video: URLs inside <code> tags (some posters wrap MEGA/GoFile links in code blocks)
  containerEl.querySelectorAll("code").forEach((codeEl) => {
    const text = codeEl.textContent.trim();
    if (!text.startsWith("http")) return;
    try {
      const host = new URL(text).hostname.toLowerCase().replace("www.", "");
      if (VIDEO_DOMAINS.some((d) => host.includes(d)) && !isNonVideoPath(text)) {
        if (!videos.some((v) => v.url === text)) {
          videos.push({
            url: text, priority: getVideoPriority(text, !isOP),
            source: isOP ? "OP" : "comment", label: getVideoLabel(text),
            isBundle: isBundleUrl(text),
          });
        }
      }
    } catch (e) {}
  });

  // Scripts: .funscript-link-container
  containerEl.querySelectorAll('a.funscript-link-container[href*=".funscript"]').forEach((link) => {
    const href = link.getAttribute("href");
    if (href && !href.startsWith("blob:") && href.includes(".funscript")) {
      const fullUrl = href.startsWith("http") ? href : `https://discuss.eroscripts.com${href}`;
      const nameEl = link.querySelector("a") || link;
      const fname = cleanScriptName(nameEl.textContent, fullUrl);
      const axis = detectAxis(fname);
      const author = detectScriptAuthor(link);
      scripts.push({
        url: fullUrl, source: isOP ? "OP" : "comment",
        filename: fname, axis, isMultiAxis: axis !== "main",
        author: author, note: _linkNote(link),
      });
      setLabels.set(fullUrl, _scriptSetLabel(link));
    }
  });

  // Scripts: fallback direct .funscript links
  if (scripts.length === 0) {
    containerEl.querySelectorAll('a[href$=".funscript"]').forEach((link) => {
      const href = link.getAttribute("href");
      if (href && !href.startsWith("blob:")) {
        const fullUrl = href.startsWith("http") ? href : `https://discuss.eroscripts.com${href}`;
        if (!scripts.some((s) => s.url === fullUrl)) {
          const fname = cleanScriptName(link.textContent, fullUrl);
          const axis = detectAxis(fname);
          const author = detectScriptAuthor(link);
          scripts.push({
            url: fullUrl, source: isOP ? "OP" : "comment",
            filename: fname, axis, isMultiAxis: axis !== "main",
            author: author, note: _linkNote(link),
          });
          setLabels.set(fullUrl, _scriptSetLabel(link));
        }
      }
    });
  }

  // Scripts: external hosting links mentioning "script"
  containerEl.querySelectorAll("a[href]").forEach((link) => {
    const href = link.getAttribute("href");
    if (!href) return;
    const text = (link.textContent || "").toLowerCase();
    if (
      (text.includes("multi-axis") || text.includes("multi axis") ||
       text.includes("funscript") || text.includes("script")) &&
      !href.includes(".funscript") && !href.startsWith("blob:") && !href.startsWith("#")
    ) {
      try {
        const host = new URL(href).hostname.toLowerCase();
        if (host.includes("mega.nz") || host.includes("pixeldrain.com") ||
            host.includes("gofile.io") || host.includes("drive.google.com")) {
          scripts.push({
            url: href, source: isOP ? "OP" : "comment",
            filename: `[External] ${link.textContent.trim()}`,
            isMultiAxis: true, isExternal: true, note: _linkNote(link),
          });
        }
      } catch (e) {}
    }
  });

  // Unknown-host videos under an explicit "Video Link" heading (artist sites
  // etc.). Added last + low priority so known hosts always win; deduped.
  for (const v of _extractHeadingScopedVideos(containerEl, isOP)) {
    if (!videos.some((x) => x.url === v.url)) videos.push(v);
  }

  _labelRepeatedScripts(scripts, (s) => setLabels.get(s.url) || "");
  return { videos, scripts };
}

// The label of the spoiler a script link sits in — "(soothing)" in
// <details><summary>(soothing)</summary>… — or "" when it sits in none or
// the summary is no short label.
function _scriptSetLabel(linkEl) {
  try {
    const det = linkEl.closest("details");
    const sum = det && det.querySelector(":scope > summary");
    if (!sum) return "";
    const t = (sum.textContent || "").replace(/[\u200b-\u200d\ufeff]/g, "")
      .replace(/\s+/g, " ").trim().replace(/^[(\[（【]\s*(.*?)\s*[)\]）】]$/, "$1").replace(/[:：]$/, "").trim();
    return t.length > 0 && t.length <= 30 && !/\.funscript$/i.test(t) ? t : "";
  } catch (e) { return ""; }
}

// One post giving several sets of one script under the same file names
// (a soft, a medium and an intense take, each set in its own spoiler):
// as names they are all "<Work>.funscript", "<Work>.pitch.funscript"…, so
// the backend saw one set with numbered copies. Each set's label goes into
// its names — "<Work> (soothing).pitch.funscript" — making them variant
// sets. Pure: labelOf(script) → label.
function _labelRepeatedScripts(scripts, labelOf) {
  const byName = new Map();
  for (const s of scripts) {
    const k = (s.filename || "").toLowerCase();
    if (!byName.has(k)) byName.set(k, new Set());
    byName.get(k).add(labelOf(s));
  }
  const repeated = [...byName.values()].some((ls) => ls.size >= 2 && ![...ls].includes(""));
  if (!repeated) return scripts;
  for (const s of scripts) {
    const label = labelOf(s);
    const name = s.filename || "";
    if (!label || !/\.funscript$/i.test(name)) continue;
    const stem = name.replace(/\.funscript$/i, "");
    const dot = s.axis && s.axis !== "main" ? stem.lastIndexOf(".") : -1;
    const base = dot > 0 ? stem.slice(0, dot) : stem;
    const axis = dot > 0 ? stem.slice(dot) : "";
    s.filename = `${base} (${label})${axis}.funscript`;
    // The backend renames a script after the server's own name; the label
    // goes along apart so it is put back into that name.
    s.setLabel = label;
  }
  return scripts;
}

// ─── Section-based OP parsing (for multi-video collection posts) ───

/**
 * Check if a heading is just a formatted video link (Discourse renders bare
 * MEGA/Pixeldrain/etc. links on their own line as H3 "onebox" elements).
 * These should NOT be treated as section headings.
 */
function isVideoLinkHeading(heading) {
  const links = heading.querySelectorAll("a[href]:not(.anchor)");
  for (const link of links) {
    try {
      const host = new URL(link.href).hostname.toLowerCase().replace("www.", "");
      if (VIDEO_DOMAINS.some((d) => host.includes(d))) return true;
    } catch (e) {}
  }
  return false;
}

// A heading whose links include a funscript attachment is a download line
// styled as a heading, not a section title.
function isScriptLinkHeading(heading) {
  const links = heading.querySelectorAll("a[href]:not(.anchor)");
  for (const link of links) {
    if (/\.funscript$/i.test(link.getAttribute("href") || "")) return true;
  }
  return false;
}

/**
 * Split the OP's .cooked element into heading-delimited sections.
 * Uses DOM position to associate links with their preceding heading,
 * regardless of nesting depth. Returns array of { name, videos[], scripts[] }.
 */
// True when a <details> block holds real downloads — at least one video
// link and one funscript link — rather than a preview, heatmap or changelog.
function _detailsHoldsWorks(detailsEl) {
  let hasScript = false;
  let hasVideo = false;
  detailsEl.querySelectorAll("a[href]").forEach((link) => {
    const href = link.getAttribute("href") || "";
    if (!href || href.startsWith("#") || href.startsWith("blob:")) return;
    if (/\.funscript$/i.test(href)) { hasScript = true; return; }
    if (href.includes("discuss.eroscripts.com")) return;
    try {
      const host = new URL(href).hostname.toLowerCase().replace("www.", "");
      if (VIDEO_DOMAINS.some((d) => host.includes(d)) && !isNonVideoPath(href)) hasVideo = true;
    } catch (e) {}
  });
  return hasScript && hasVideo;
}

function parseOPSections(cookedEl) {
  // 1. Find all headings at any depth (skip those inside table/aside/
  //    blockquote). Headings inside <details> are decorative as a rule
  //    (spoilered previews, heatmaps, changelogs) — except when the OP
  //    folds its whole catalogue into spoilers ("2018 (3 scripts)" …) and
  //    lays each work out under its own heading inside. Those headings
  //    count when two or more sit in details blocks that hold real
  //    downloads; a single spoilered work stays part of the section
  //    around it.
  const headings = [];
  const spoilered = [];
  const walker = document.createTreeWalker(cookedEl, NodeFilter.SHOW_ELEMENT);
  let node;
  while ((node = walker.nextNode())) {
    if (/^H[1-4]$/i.test(node.tagName)) {
      const nested = node.closest("details, table, aside, blockquote");
      const isNested = nested && cookedEl.contains(nested) && nested !== cookedEl;
      if (isNested && nested.tagName !== "DETAILS") continue;
      // Skip headings that are just formatted video links (e.g. MEGA links
      // as H3) — and headings that carry the work's download links inline
      // ("Video: <a> Script: <a>"): those are content, not a title.
      if (isVideoLinkHeading(node) || isScriptLinkHeading(node)) continue;
      if (isNested) {
        if (_detailsHoldsWorks(nested)) spoilered.push(node);
        continue;
      }
      headings.push(node);
    }
  }
  if (spoilered.length >= 2) {
    headings.push(...spoilered);
    headings.sort((a, b) =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
  }

  if (headings.length < 2) return [];

  // 2. Build section stubs
  const sectionMap = headings.map((h) => ({
    _heading: h,
    name: h.textContent.trim(),
    videos: [],
    scripts: [],
  }));

  // 3. Helper: find which section an element belongs to (last heading before it)
  function findSection(el) {
    for (let i = sectionMap.length - 1; i >= 0; i--) {
      const pos = sectionMap[i]._heading.compareDocumentPosition(el);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return sectionMap[i];
    }
    return null;
  }

  // 4. Assign video links to sections
  cookedEl.querySelectorAll("a[href]").forEach((link) => {
    const href = link.getAttribute("href");
    if (!href || href.startsWith("blob:") || href.startsWith("#")) return;
    if (href.includes("discuss.eroscripts.com") && !href.includes(".funscript")) return;
    const airId = _airscriptsShareId(href);
    if (airId) {
      const sec = findSection(link);
      if (sec && !sec.scripts.some((s) => s.url === href)) {
        const fn = _airscriptsFilename(link, airId);
        const axis = detectAxis(fn);
        sec.scripts.push({
          url: href, source: "OP", filename: fn, axis,
          isMultiAxis: axis !== "main", author: detectScriptAuthor(link),
        });
      }
      return;
    }
    try {
      const host = new URL(href).hostname.toLowerCase().replace("www.", "");
      if (VIDEO_DOMAINS.some((d) => host.includes(d)) && !isNonVideoPath(href)) {
        const sec = findSection(link);
        if (!sec) return;
        const metaFn = _linkMetaFilename(href);
        if (_isScriptFilename(metaFn)) {
          // A funscript hosted on a file-locker — count it as a script so it
          // doesn't make its section look like a "video section" and wrongly
          // trip collection mode.
          if (!sec.scripts.some((s) => s.url === href)) {
            const axis = detectAxis(metaFn);
            sec.scripts.push({
              url: href, source: "OP", filename: metaFn, axis,
              isMultiAxis: axis !== "main", author: detectScriptAuthor(link),
            });
          }
        } else if (!sec.videos.some((v) => v.url === href)) {
          sec.videos.push({
            url: href, priority: getVideoPriority(href, false),
            source: "OP", label: getVideoLabel(href), isBundle: isBundleUrl(href),
          });
        }
      }
    } catch (e) {}
  });

  // 4b. Assign video URLs inside <code> tags to sections
  cookedEl.querySelectorAll("code").forEach((codeEl) => {
    const text = codeEl.textContent.trim();
    if (!text.startsWith("http")) return;
    try {
      const host = new URL(text).hostname.toLowerCase().replace("www.", "");
      if (VIDEO_DOMAINS.some((d) => host.includes(d)) && !isNonVideoPath(text)) {
        const sec = findSection(codeEl);
        if (sec && !sec.videos.some((v) => v.url === text)) {
          sec.videos.push({
            url: text, priority: getVideoPriority(text, false),
            source: "OP", label: getVideoLabel(text), isBundle: isBundleUrl(text),
          });
        }
      }
    } catch (e) {}
  });

  // 5. Assign script links to sections
  cookedEl.querySelectorAll('a.funscript-link-container[href*=".funscript"], a[href$=".funscript"]').forEach((link) => {
    const href = link.getAttribute("href");
    if (!href || href.startsWith("blob:")) return;
    const fullUrl = href.startsWith("http") ? href : `https://discuss.eroscripts.com${href}`;
    const sec = findSection(link);
    if (sec && !sec.scripts.some((s) => s.url === fullUrl)) {
      const nameEl = link.querySelector("a") || link;
      const fname = cleanScriptName(nameEl.textContent, fullUrl);
      const axis = detectAxis(fname);
      const author = detectScriptAuthor(link);
      sec.scripts.push({
        url: fullUrl, source: "OP", filename: fname, axis, isMultiAxis: axis !== "main",
        author: author,
      });
    }
  });

  // 6. Clean up and return only sections with content
  return sectionMap
    .filter((s) => s.videos.length > 0 || s.scripts.length > 0)
    .map((s) => ({ name: s.name, videos: s.videos, scripts: s.scripts }));
}

// Pure: whether the OP's sections are separate works (collection mode).
// Two or more sections must each carry a video of their own AND scripts. A
// link repeated under a later heading ("Video link" then again beside the
// script) is the same video, and a section that only links other works (a
// series' earlier episodes under "Notes") is not a work of this post —
// single mode's work plan sorts those out by name and length.
function _isCollectionLayout(sections) {
  const seen = new Set();
  let works = 0;
  for (const sec of sections || []) {
    const own = (sec.videos || []).filter((v) => !seen.has(v.url));
    for (const v of sec.videos || []) seen.add(v.url);
    if (own.length > 0 && (sec.scripts || []).length > 0) works += 1;
  }
  return works >= 2;
}

// ─── Forum request gate ───
//
// Every request this script makes to the forum itself (topic JSON, the rest
// of a thread, upload short-urls) waits its turn here: one at a time, at
// least _FORUM_MIN_GAP_MS after the previous one, and a 429 pauses the whole
// gate for the server's Retry-After instead of failing the caller. The slot
// and the pause are shared with the other EroScripts tabs through
// localStorage (best effort: a tab that loses the race only goes early by a
// gap), so ten tabs opened at once still read the forum one by one.
const _FORUM_MIN_GAP_MS = 1000;
const _FORUM_429_RETRIES = 3;
const _SHORT_URL_GAP_MS = 300;
const _FORUM_RETRY_AFTER_DEFAULT_S = 30;
const _FORUM_RETRY_AFTER_MAX_S = 180;
// A request with no answer by then is given up: one stalled connection (a
// short-url HEAD following its redirect to the CDN) held the gate, and so
// every forum read after it, for good — a 114-topic batch stopped at card 2.
const _FORUM_FETCH_TIMEOUT_MS = 30000;
const _FORUM_SLOT_KEY = "funpairdl_forum_next_slot";
const _FORUM_PAUSE_KEY = "funpairdl_forum_pause_until";
let _forumGate = Promise.resolve();
let _forumNextAt = 0;
let _forumPauseUntil = 0;

function _sharedNumber(key) {
  try { return Number(localStorage.getItem(key)) || 0; } catch (e) { return 0; }
}

function _setSharedNumber(key, value) {
  try { localStorage.setItem(key, String(value)); } catch (e) {}
}

// Pure: milliseconds a Retry-After header asks for (seconds or an HTTP
// date), clamped to [1 s, _FORUM_RETRY_AFTER_MAX_S]; the default when absent
// or unreadable.
function _retryAfterMs(header, now) {
  const t = now || Date.now();
  let secs = NaN;
  const raw = String(header == null ? "" : header).trim();
  if (/^\d+(\.\d+)?$/.test(raw)) secs = parseFloat(raw);
  else if (raw) {
    const at = Date.parse(raw);
    if (!isNaN(at)) secs = (at - t) / 1000;
  }
  if (!isFinite(secs) || secs <= 0) secs = raw ? 1 : _FORUM_RETRY_AFTER_DEFAULT_S;
  return Math.round(Math.min(Math.max(secs, 1), _FORUM_RETRY_AFTER_MAX_S) * 1000);
}

// fetch() that rejects (AbortError) when no response has arrived within ms.
// The timer stops at the response headers: reading the body is the caller's.
async function _fetchWithTimeout(url, init, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// fetch() for a forum URL behind the gate. opts.minGap overrides the spacing
// (short-url HEADs are light); opts.onWait(ms, reason) is told when the
// caller is about to wait long enough to be worth showing; opts.timeout
// overrides _FORUM_FETCH_TIMEOUT_MS.
function forumFetch(url, opts = {}) {
  const { minGap = _FORUM_MIN_GAP_MS, onWait, timeout = _FORUM_FETCH_TIMEOUT_MS, ...init } = opts;
  const run = _forumGate.then(async () => {
    for (let attempt = 0; ; attempt++) {
      const now = Date.now();
      const pause = Math.max(_forumPauseUntil, _sharedNumber(_FORUM_PAUSE_KEY));
      const slot = Math.max(_forumNextAt, _sharedNumber(_FORUM_SLOT_KEY), now, pause);
      _forumNextAt = slot + minGap;
      _setSharedNumber(_FORUM_SLOT_KEY, _forumNextAt);
      const wait = slot - now;
      if (wait > 0) {
        if (onWait && wait >= 1500) {
          try { onWait(wait, pause > now ? "rate_limited" : "queued"); } catch (e) {}
        }
        await new Promise((r) => setTimeout(r, wait));
      }
      const resp = await _fetchWithTimeout(url, { credentials: "include", ...init }, timeout);
      if (resp.status !== 429 || attempt >= _FORUM_429_RETRIES) return resp;
      const ms = _retryAfterMs(resp.headers && resp.headers.get("retry-after"));
      _forumPauseUntil = Date.now() + ms;
      _setSharedNumber(_FORUM_PAUSE_KEY, _forumPauseUntil);
      console.warn(`FunPairDL: forum rate limit (429) — pausing ${Math.round(ms / 1000)}s`, url);
    }
  });
  _forumGate = run.catch(() => undefined);
  return run;
}

// ─── Whole threads ───
//
// /t/<id>.json carries about twenty posts plus the ids of all of them
// (post_stream.stream); the rest come from /t/<id>/posts.json twenty ids at a
// time. Replacement links live wherever a thread's later replies put them,
// so a topic is read to the end (capped — a pathological thread stops at
// _TOPIC_MAX_POSTS and says so in the console).
const _TOPIC_POSTS_PER_PAGE = 20;
const _TOPIC_MAX_POSTS = 1000;

// Pure: the post ids still to read, in thread order, in pages of `per`.
function _remainingPostPages(stream, havePosts, per = _TOPIC_POSTS_PER_PAGE, cap = _TOPIC_MAX_POSTS) {
  const have = new Set((havePosts || []).map((p) => p && p.id).filter((id) => typeof id === "number"));
  const room = Math.max(0, cap - have.size);
  const missing = (stream || []).filter((id) => typeof id === "number" && !have.has(id)).slice(0, room);
  const pages = [];
  for (let i = 0; i < missing.length; i += per) pages.push(missing.slice(i, i + per));
  return pages;
}

// Append the unread posts of `data` (a /t/<id>.json document) in place.
// A failed page stops the read: what was read so far is still worth using.
async function _readRemainingPosts(tid, data, opts = {}) {
  const ps = data && data.post_stream;
  if (!ps || !Array.isArray(ps.posts)) return data;
  const stream = ps.stream || [];
  const pages = _remainingPostPages(stream, ps.posts);
  const total = Math.min(stream.length, _TOPIC_MAX_POSTS);
  if (stream.length > _TOPIC_MAX_POSTS) {
    console.warn(`FunPairDL: topic ${tid} has ${stream.length} posts; reading the first ${_TOPIC_MAX_POSTS}`);
  }
  for (const page of pages) {
    if (opts.onProgress) { try { opts.onProgress(ps.posts.length, total); } catch (e) {} }
    const q = page.map((id) => `post_ids[]=${id}`).join("&");
    let more = null;
    try {
      const resp = await forumFetch(`/t/${tid}/posts.json?${q}`, { onWait: opts.onWait });
      if (resp.ok) more = ((await resp.json()).post_stream || {}).posts;
      else console.warn(`FunPairDL: topic ${tid} posts page failed (${resp.status}); stopping`);
    } catch (e) { console.warn(`FunPairDL: topic ${tid} posts page failed:`, e); }
    if (!Array.isArray(more) || more.length === 0) break;
    ps.posts.push(...more);
  }
  ps.posts.sort((a, b) => (a.post_number || 0) - (b.post_number || 0));
  data._readAll = true;
  return data;
}

// ─── Cloaked post recovery ───

function _getPreloadedPosts() {
  // Discourse stores all initial posts in a preloaded JSON blob.
  // Cloaked (lazy-loaded) posts aren't in the DOM but their content is here.
  try {
    const el = document.querySelector("#data-preloaded");
    if (!el || !el.dataset.preloaded) return [];
    const preloaded = JSON.parse(el.dataset.preloaded);
    for (const [key, value] of Object.entries(preloaded)) {
      if (!key.startsWith("topic_")) continue;
      const topicData = JSON.parse(value);
      return (topicData.post_stream?.posts || []).map((p) => ({
        postNumber: p.post_number,
        cooked: p.cooked || "",
        username: p.username || "",
      }));
    }
  } catch (e) {
    console.warn("FunPairDL: Failed to parse preloaded posts:", e);
  }
  return [];
}

// Discourse embeds per-post link metadata (`link_counts`) in the preloaded
// topic JSON, including each link's resolved title — e.g. a pixeldrain link's
// title is "Script Demo 01_2026.funscript ~ pixeldrain". This is the only
// reliable way to tell, at parse time (before any probe), that a funscript is
// hosted on a file-locker (pixeldrain/mega/gofile) rather than uploaded as a
// .funscript. Without it such a link looks identical to a video link and both
// gets miscounted as a "video" (breaking section/collection detection) and
// misclassified downstream.
let LINK_FILENAME_MAP = null;
let _METADATA_TOPIC_ID = null;  // topic id the current map was fetched for
let _LINK_MAP_GEN = 0;          // bumped whenever the map is replaced

function _mapFromPosts(posts, map) {
  for (const p of (posts || [])) {
    for (const lc of (p.link_counts || [])) {
      // title is "<filename> ~ <host>" for file hosts; strip the host part.
      if (lc && lc.url && lc.title) {
        const fn = lc.title.split(" ~ ")[0].trim();
        if (fn) map[lc.url] = fn;
      }
    }
  }
  return map;
}

// SSR fallback: the `#data-preloaded` blob holds the topic's posts ONLY on a
// direct full-page load. After SPA navigation it carries the previous page
// (e.g. the category listing) instead, so this often comes back empty — the
// authoritative source is ensureLinkMetadata()'s fetch.
function _buildLinkFilenameMap() {
  const map = {};
  try {
    const el = document.querySelector("#data-preloaded");
    if (el && el.dataset.preloaded) {
      const preloaded = JSON.parse(el.dataset.preloaded);
      for (const [key, value] of Object.entries(preloaded)) {
        if (!key.startsWith("topic_")) continue;
        _mapFromPosts(JSON.parse(value).post_stream?.posts, map);
        break;
      }
    }
  } catch (e) {
    console.warn("FunPairDL: link metadata parse failed:", e);
  }
  return map;
}

function _currentTopicId() {
  const m = location.pathname.match(/\/t\/[^/]+\/(\d+)/);
  return m ? m[1] : null;
}

// The current topic's JSON as last fetched (posts appended by
// _readRemainingPosts when the whole thread was asked for).
let _TOPIC_DATA = null;
let _TOPIC_DATA_TID = null;
let _topicFetchInflight = null;  // { tid, full, promise }

// Fetch the topic JSON to get every link's resolved title (filename). Reliable
// regardless of how the topic was reached (full load vs SPA). Cached per topic.
// `full` also reads the rest of the thread (the panel asks for it; page load
// only warms the first page).
async function ensureLinkMetadata(full = false) {
  const tid = _currentTopicId();
  if (!tid) return;
  const have = _TOPIC_DATA_TID === tid && _TOPIC_DATA;
  if (_METADATA_TOPIC_ID === tid && LINK_FILENAME_MAP && have && (!full || _TOPIC_DATA._readAll)) return;
  const inflight = _topicFetchInflight;
  if (inflight && inflight.tid === tid && (inflight.full || !full)) return inflight.promise;
  const promise = (async () => {
    if (inflight && inflight.tid === tid) await inflight.promise.catch(() => {});
    try {
      let data = (_TOPIC_DATA_TID === tid) ? _TOPIC_DATA : null;
      if (!data) {
        const resp = await forumFetch(`/t/${tid}.json`);
        if (!resp.ok) return;
        data = await resp.json();
      }
      if (full && !data._readAll) await _readRemainingPosts(tid, data);
      _TOPIC_DATA = data;
      _TOPIC_DATA_TID = tid;
      LINK_FILENAME_MAP = _mapFromPosts(data.post_stream?.posts, {});
      _LINK_MAP_GEN += 1;
      _METADATA_TOPIC_ID = tid;
    } catch (e) {
      console.warn("FunPairDL: topic metadata fetch failed:", e);
    }
  })();
  _topicFetchInflight = { tid, full, promise };
  try { await promise; } finally {
    if (_topicFetchInflight && _topicFetchInflight.promise === promise) _topicFetchInflight = null;
  }
}

// Posts of the current topic that the live page may not have rendered:
// the fetched thread when there is one, else (only while Discourse cloaks
// posts) the preloaded blob.
function _supplementPosts(root) {
  const tid = _currentTopicId();
  if (_TOPIC_DATA && _TOPIC_DATA_TID === tid) {
    return ((_TOPIC_DATA.post_stream && _TOPIC_DATA.post_stream.posts) || []).map((p) => ({
      postNumber: p.post_number, cooked: p.cooked || "", username: p.username || "",
    }));
  }
  return root.querySelectorAll(".post-stream--cloaked").length > 0 ? _getPreloadedPosts() : [];
}

function _linkMetaFilename(url) {
  if (LINK_FILENAME_MAP === null) { LINK_FILENAME_MAP = _buildLinkFilenameMap(); _LINK_MAP_GEN += 1; }
  return LINK_FILENAME_MAP[url] || "";
}

function _isScriptFilename(fn) {
  return /\.funscript$/i.test((fn || "").trim());
}

// AIRscripts share page (airscripts.fun/s/<id>): a free single funscript
// behind a download button. The link reads "1234567.funscript: free, quick
// download on AIRscripts"; the backend resolves the button's file.
function _airscriptsShareId(url) {
  try {
    const u = new URL(url);
    if (u.hostname.toLowerCase().replace("www.", "") !== "airscripts.fun") return "";
    const m = u.pathname.match(/^\/s\/([A-Za-z0-9_-]+)\/?$/);
    return m ? m[1] : "";
  } catch (e) { return ""; }
}

function _airscriptsFilename(link, id) {
  const m = (link.textContent || "").match(/([^\s:]+\.funscript)/i);
  return m ? m[1] : `airscripts ${id}.funscript`;
}

// True when a section heading is a generic container label ("Downloads",
// "Video link", "1080p", "Remake", …) rather than the work's real name —
// such sections should borrow the topic title instead of naming a folder
// after the heading. Leading/trailing decorative characters that posters add
// (༺ ༻ ─ ✧ emoji …) are stripped first so "༺Downloads" still reads generic.
function _isGenericSectionName(name) {
  const sname = (name || "").trim()
    .replace(/^[^\p{L}\p{N}]+/u, "").replace(/[^\p{L}\p{N}]+$/u, "")
    .replace(/:+$/, "").replace(/\s*\(.*\)\s*$/, "").trim();
  return (
    /^(videos?|funscripts?|scripts?|downloads?|direct\s*downloads?|links?|files?|media|mega|gofile|pixeldrain|dropbox|google\s*drive|onedrive|mirror|aio|drives?|sources?|embeds?|embedded|streams?|streaming|host(?:ing|ed)?|cloud|storage|bundles?|packs?|collections?|all[\s-]*in[\s-]*one|free|paid|premium|previews?)\s*\d*\b/i.test(sname) ||
    /^\d{3,4}p?$/i.test(sname) || /^[248]k$/i.test(sname) ||
    /^(remake|remade|original|remaster(?:ed)?|updated?|re-?script(?:ed)?|v\d+|version\s*\d*|alt(?:ernate|ernative)?)\b/i.test(sname)
  );
}

// ─── Collection mode: hand orphan scripts to the video section they name ───
//
// A common OP layout is one heading per work (each with its video link) and
// then ONE generic "Script"/"Downloads" heading holding every funscript.
// Section parsing faithfully yields N video-only sections plus a script-only
// section, which would send N videos without scripts and a pile of scripts
// without a video. Scripts are named after the work, so match each one to
// the section whose heading it contains and move it there.

// Encoding noise that appears in filenames but never identifies a work.
const _NAME_NOISE_RE =
  /(?<![a-z0-9])(?:\d{3,4}p|[248]k|\d{1,3}\s?fps|h\.?26[45]|x26[45]|hevc|av1|no[-_ ]?wm|wm)(?![a-z0-9])/g;

function _squashName(s) {
  return (s || "").toLowerCase().replace(_NAME_NOISE_RE, " ").replace(/[^a-z0-9]+/g, "");
}

function _nameTokens(s) {
  return new Set(
    (s || "").toLowerCase().replace(_NAME_NOISE_RE, " ")
      .split(/[^a-z0-9]+/).filter((t) => t.length >= 3));
}

// Squashed forms of a heading and of each "A / B", "A | B", "A - B",
// "A [B]" part of it. A script whose squashed stem contains one of these
// belongs to that heading.
function _sectionNameKeys(name) {
  const keys = new Set();
  const parts = (name || "").split(/\s*(?:\/|\||—|–|:|[\[\]()])\s*|\s+-\s+/);
  for (const p of parts) {
    const sq = _squashName(p);
    if (sq.length >= 4) keys.add(sq);
  }
  const whole = _squashName(name);
  if (whole.length >= 4) keys.add(whole);
  return keys;
}

// Pure: returns the sections with every script from a generic-named,
// video-less section moved into the video section it names. Scripts that
// name no section (or name several equally) stay put; an emptied donor
// section is dropped. Scoring: a heading key found inside the script name
// wins by key length; else a distinctive (unique-to-one-section, 4+ char)
// heading word equal to a script word. Keys/words shared by 2+ video
// sections (series name, author) never decide.
function _distributeOrphanScripts(sections) {
  const videoSecs = sections.filter((s) => s.videos.length > 0);
  if (videoSecs.length < 2) return sections;
  const donors = sections.filter(
    (s) => s.videos.length === 0 && s.scripts.length > 0 && _isGenericSectionName(s.name));
  if (donors.length === 0) return sections;

  const keyDf = {};
  const tokDf = {};
  const info = videoSecs.map((s) => {
    const keys = _sectionNameKeys(s.name);
    const toks = _nameTokens(s.name);
    for (const k of keys) keyDf[k] = (keyDf[k] || 0) + 1;
    for (const t of toks) tokDf[t] = (tokDf[t] || 0) + 1;
    return { s, keys, toks };
  });

  function _match(filename) {
    const stem = (filename || "").replace(/\.funscript$/i, "");
    const sq = _squashName(stem);
    const toks = _nameTokens(stem);
    let best = null, bestScore = 0, tie = false;
    for (const { s, keys, toks: stoks } of info) {
      let score = 0;
      for (const k of keys) {
        if (keyDf[k] === 1 && sq.includes(k)) score = Math.max(score, k.length);
      }
      if (!score) {
        for (const t of stoks) {
          if (t.length >= 4 && tokDf[t] === 1 && toks.has(t)) score = Math.max(score, t.length);
        }
      }
      if (!score) continue;
      if (score > bestScore) { best = s; bestScore = score; tie = false; }
      else if (score === bestScore) tie = true;
    }
    return tie ? null : best;
  }

  for (const d of donors) {
    const keep = [];
    for (const sc of d.scripts) {
      const target = _match(sc.filename);
      if (!target) { keep.push(sc); continue; }
      if (!target.scripts.some((x) => x.url === sc.url)) target.scripts.push(sc);
    }
    d.scripts = keep;
  }
  return sections.filter((s) => s.videos.length > 0 || s.scripts.length > 0);
}

// ─── Per-post in-DOM pairing helpers (for auto-grouping) ───

/**
 * Index every element under `root` in document order so we can compute
 * the "distance" between any two links by ordinal — used to match each
 * script to its nearest video within a comment that contains multiple
 * videos.
 */
function _buildElementIndex(root) {
  const index = new Map();
  let i = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let node = walker.currentNode;
  while ((node = walker.nextNode())) {
    index.set(node, i++);
  }
  return index;
}

/**
 * Build a lookup of URL → document-order ordinal for every `<a href>` and
 * raw-URL `<code>` under `cookedEl`. Built ONCE per post and passed to
 * `_urlOrdinal` — the old per-URL querySelectorAll pass was O(items × links)
 * (audit [2a]). Links are indexed before codes and first occurrence wins,
 * matching the old lookup precedence.
 */
function _buildUrlOrdinalMap(cookedEl, elIndex) {
  const map = new Map();
  cookedEl.querySelectorAll("a[href]").forEach((link) => {
    const href = link.getAttribute("href");
    if (!href || map.has(href)) return;
    const ord = elIndex.get(link);
    if (ord === undefined) return;
    map.set(href, ord);
    // Uploaded scripts are extracted with an absolute URL while the DOM
    // href is site-relative ("/uploads/short-url/…"); without this alias
    // every script looked unplaceable and all fell to the first video.
    if (href.startsWith("/")) {
      const abs = `https://discuss.eroscripts.com${href}`;
      if (!map.has(abs)) map.set(abs, ord);
    }
  });
  cookedEl.querySelectorAll("code").forEach((code) => {
    const text = code.textContent.trim();
    if (!text || map.has(text)) return;
    const ord = elIndex.get(code);
    if (ord !== undefined) map.set(text, ord);
  });
  return map;
}

/**
 * Ordinal position of the element representing `url`, from the prebuilt
 * per-post map (see _buildUrlOrdinalMap). Returns Infinity if not found.
 */
function _urlOrdinal(ordMap, url) {
  const ord = ordMap.get(url);
  return ord === undefined ? Infinity : ord;
}

/**
 * Within one post, decide how videos and scripts pair up:
 *   - No videos:     one sub-group with all scripts (orphan-script comment).
 *   - One video:     one sub-group with everything (the common case).
 *   - Many videos:   one sub-group per video, scripts attached to whichever
 *                    video they sit closest to in the DOM. Orphans go to
 *                    the first sub-group.
 */
function _pairWithinPost(cookedEl, videos, scripts) {
  // Each sub-group carries the work name its video's heading gives it ("" when
  // there is none) — collection mode shows comment sub-groups as sections.
  if (videos.length === 0) {
    return scripts.length > 0 ? [{ name: "", videos: [], scripts }] : [];
  }
  if (videos.length === 1) {
    return [{ name: _workNameFromHeading(cookedEl, videos[0].url), videos, scripts }];
  }

  const elIndex = _buildElementIndex(cookedEl);
  const ordMap = _buildUrlOrdinalMap(cookedEl, elIndex);
  const videoOrds = videos.map((v) => _urlOrdinal(ordMap, v.url));
  const scriptOrds = scripts.map((s) => _urlOrdinal(ordMap, s.url));
  const buckets = videos.map(() => []);

  // Posts lay works out consistently: "video, its script, next video, its
  // script…" or the reverse. A video's ordinal is its first link — for a
  // onebox card that is the card's top — so the script after a card sits
  // nearer the NEXT card's top than its own card's; plain nearest-ordinal
  // would pair every script with the following video. Decide the layout
  // from whichever comes first, then walk in that direction.
  const firstV = Math.min(...videoOrds.filter(Number.isFinite), Infinity);
  const firstS = Math.min(...scriptOrds.filter(Number.isFinite), Infinity);
  const videoFirst = firstV <= firstS;

  function _nearest(sOrd) {
    let best = 0;
    let bestDist = Math.abs(sOrd - videoOrds[0]);
    for (let i = 1; i < videoOrds.length; i++) {
      const d = Math.abs(sOrd - videoOrds[i]);
      if (d < bestDist) { bestDist = d; best = i; }
    }
    return best;
  }

  scripts.forEach((s, si) => {
    const sOrd = scriptOrds[si];
    let pick = -1;
    if (Number.isFinite(sOrd)) {
      if (videoFirst) {
        // Last video above the script.
        for (let i = 0; i < videoOrds.length; i++) {
          if (Number.isFinite(videoOrds[i]) && videoOrds[i] <= sOrd) pick = i;
        }
      } else {
        // First video below the script.
        for (let i = 0; i < videoOrds.length; i++) {
          if (Number.isFinite(videoOrds[i]) && videoOrds[i] >= sOrd) { pick = i; break; }
        }
      }
    }
    if (pick < 0) pick = _nearest(sOrd);
    buckets[pick].push(s);
  });
  return videos.map((v, i) => ({
    name: _workNameFromHeading(cookedEl, v.url), videos: [v], scripts: buckets[i],
  }));
}

// Collection mode: each comment post's in-post pairing becomes its own
// section ("#7 @user"), so a commenter's alternate cuts are offered as
// separate works instead of one flat Comments pile. Entries are indices into
// the deduped comment arrays — the row keys "cv-N"/"cs-N" are those indices
// — and a URL already claimed by an earlier group is not listed twice.
function _buildCommentGroups(perPost, commentVideos, commentScripts) {
  const vIdx = new Map(commentVideos.map((v, i) => [v.url, i]));
  const sIdx = new Map(commentScripts.map((s, i) => [s.url, i]));
  const usedV = new Set();
  const usedS = new Set();
  const groups = [];
  for (const p of perPost) {
    if (p.isOP) continue;
    for (const sg of p.subGroups) {
      const videos = [];
      const scripts = [];
      for (const v of sg.videos) {
        const i = vIdx.get(v.url);
        if (i !== undefined && !usedV.has(i)) { usedV.add(i); videos.push(i); }
      }
      for (const s of sg.scripts) {
        const i = sIdx.get(s.url);
        if (i !== undefined && !usedS.has(i)) { usedS.add(i); scripts.push(i); }
      }
      if (videos.length === 0 && scripts.length === 0) continue;
      groups.push({
        id: `c${groups.length}`,
        name: sg.name || "",
        label: `#${p.postNumber}${p.username ? ` @${p.username}` : ""}`,
        excerpt: p.excerpt || "",
        videos, scripts,
      });
    }
  }
  // Defensive: anything no post claimed still gets a row.
  const restV = commentVideos.map((_, i) => i).filter((i) => !usedV.has(i));
  const restS = commentScripts.map((_, i) => i).filter((i) => !usedS.has(i));
  if (restV.length || restS.length) {
    groups.push({ id: `c${groups.length}`, name: "", label: "Comments", videos: restV, scripts: restS });
  }
  return groups;
}

// ─── Main parser ───

// Cloaked (lazy-loaded) posts aren't in the DOM; recovering one costs a full
// innerHTML parse + link extraction. The content is static for a given topic,
// so cache the parse per post id — parseAllPosts runs on page load AND again
// on every panel click (audit [2a]). The cache is invalidated when the topic
// changes or when the link-filename map upgrades from the SSR fallback to the
// fetched topic JSON (the map changes script-vs-video classification).
let _cloakedCacheTopicId = null;
let _cloakedCacheMapGen = -1;
const _cloakedParseCache = new Map(); // postNumber → { videos, scripts, subGroups }

// A reply quoting another post ("check this post" → the forum's quote card
// of that topic, with its links) does not offer what it quotes: those links
// belong to the quoted post. Parse a copy without the quote cards.
function _unquoted(cookedEl) {
  if (!cookedEl || !cookedEl.querySelector("aside.quote")) return cookedEl;
  const copy = cookedEl.cloneNode(true);
  copy.querySelectorAll("aside.quote").forEach((q) => q.remove());
  return copy;
}

function _parseCloakedPost(pp) {
  const tid = _currentTopicId();
  if (tid !== _cloakedCacheTopicId || _LINK_MAP_GEN !== _cloakedCacheMapGen) {
    _cloakedParseCache.clear();
    _cloakedCacheTopicId = tid;
    _cloakedCacheMapGen = _LINK_MAP_GEN;
  }
  const hit = _cloakedParseCache.get(pp.postNumber);
  if (hit) return hit;
  const tempEl = document.createElement("div");
  tempEl.innerHTML = pp.cooked;
  tempEl.querySelectorAll("aside.quote").forEach((q) => q.remove());
  const { videos, scripts } = extractLinksFromElement(tempEl, false);
  const entry = {
    videos, scripts,
    subGroups: (videos.length > 0 || scripts.length > 0)
      ? _pairWithinPost(tempEl, videos, scripts) : [],
    excerpt: _postExcerpt(tempEl),
    otherLinks: extractOtherLinks(tempEl),
  };
  _cloakedParseCache.set(pp.postNumber, entry);
  return entry;
}

function parseAllPosts(rootOverride, titleOverride, metaMapOverride) {
  // rootOverride/titleOverride/metaMapOverride: remote parsing — a detached
  // DOM rebuilt from another topic's JSON (see _parseTopicRemote). All
  // existing callers pass nothing and parse the live page as before.
  const root = rootOverride || document;
  const posts = root.querySelectorAll(".topic-post");
  if (posts.length === 0) return null;

  if (metaMapOverride) {
    // Foreign topic: use the map built from ITS json, and drop the cached
    // topic id so the live page's next parse rebuilds its own map.
    LINK_FILENAME_MAP = metaMapOverride;
    _LINK_MAP_GEN += 1;
    _METADATA_TOPIC_ID = null;
  } else if (_METADATA_TOPIC_ID !== _currentTopicId()) {
    // Prefer the metadata ensureLinkMetadata() fetched for THIS topic. Only
    // fall back to the SSR blob when we don't have a fetched map for the
    // current topic (e.g. parsed before the fetch resolved).
    LINK_FILENAME_MAP = _buildLinkFilenameMap();
    _LINK_MAP_GEN += 1;
  }

  const title = titleOverride || getTopicTitle();

  function _username(postEl) {
    const a = postEl?.querySelector(".names .username a, .first.username a");
    return (a?.textContent || "").trim();
  }
  function _postNumberOf(postEl, i) {
    const pn = postEl.dataset?.postNumber || postEl.querySelector("[data-post-number]")?.dataset?.postNumber;
    return { known: !!pn, n: pn ? parseInt(pn) : (i + 1) };
  }

  // Posts the live page hasn't rendered (cloaked, or past what Discourse
  // loaded) come from the fetched thread. A page opened deep in a long
  // thread may not hold the OP at all: it comes from there too.
  const domNums = [...posts].map((p, i) => _postNumberOf(p, i));
  const supplement = rootOverride ? [] : _supplementPosts(root);
  const domOPIdx = domNums.findIndex((x) => x.n === 1);
  const suppOP = domOPIdx < 0 ? supplement.find((pp) => pp.postNumber === 1) : null;
  let opCooked = null;
  if (domOPIdx >= 0) opCooked = posts[domOPIdx].querySelector(".cooked");
  else if (suppOP) { opCooked = document.createElement("div"); opCooked.innerHTML = suppOP.cooked; }
  else opCooked = posts[0]?.querySelector(".cooked");  // no numbers at all: first is OP
  const opIdx = domOPIdx >= 0 ? domOPIdx : (suppOP ? -1 : 0);

  // Try section-based parsing on OP. Scripts parked under a generic
  // "Script" heading are handed to the work sections they name first.
  const sections = opCooked ? _distributeOrphanScripts(parseOPSections(opCooked)) : [];

  // Every post (including OP) as one row, in thread order:
  //   { postNumber, isOP, username, videos, scripts, subGroups, excerpt, otherLinks }
  const rows = [];
  const scannedPostNumbers = new Set();

  for (let i = 0; i < posts.length; i++) {
    const { known, n: postNumber } = domNums[i];
    if (known) scannedPostNumbers.add(postNumber);
    const el = _unquoted(posts[i].querySelector(".cooked"));
    if (!el) continue;
    const isOP = i === opIdx;
    const { videos, scripts } = extractLinksFromElement(el, isOP);
    rows.push({
      postNumber, isOP, username: _username(posts[i]), videos, scripts,
      subGroups: (videos.length || scripts.length) ? _pairWithinPost(el, videos, scripts) : [],
      excerpt: isOP ? "" : _postExcerpt(el),
      otherLinks: extractOtherLinks(el),
    });
  }
  if (suppOP && opCooked) {
    const { videos, scripts } = extractLinksFromElement(opCooked, true);
    scannedPostNumbers.add(1);
    rows.push({
      postNumber: 1, isOP: true, username: suppOP.username || "", videos, scripts,
      subGroups: (videos.length || scripts.length) ? _pairWithinPost(opCooked, videos, scripts) : [],
      excerpt: "", otherLinks: extractOtherLinks(opCooked),
    });
  }
  for (const pp of supplement) {
    if (pp.postNumber <= 1 || scannedPostNumbers.has(pp.postNumber)) continue;
    const entry = _parseCloakedPost(pp);
    rows.push({
      postNumber: pp.postNumber, isOP: false, username: pp.username || "",
      videos: entry.videos, scripts: entry.scripts, subGroups: entry.subGroups,
      excerpt: entry.excerpt, otherLinks: entry.otherLinks,
    });
  }
  rows.sort((a, b) => (b.isOP - a.isOP) || (a.postNumber - b.postNumber));

  // Flat comment* arrays (collection mode) and per-post sub-groups
  // (single-mode auto-grouping).
  const commentVideos = [];
  const commentScripts = [];
  const perPost = [];
  for (const r of rows) {
    if (!r.isOP) {
      commentVideos.push(...r.videos);
      commentScripts.push(...r.scripts);
    }
    if (r.videos.length === 0 && r.scripts.length === 0) continue;
    perPost.push({
      postNumber: r.postNumber, isOP: r.isOP, username: r.username,
      excerpt: r.excerpt, subGroups: r.subGroups,
    });
  }

  // Who posted the topic: scripts from anyone else are "other authors'".
  const _opRow = rows.find((r) => r.isOP);
  const _opUsername = (_opRow && _opRow.username) || _username(posts[0]) || "";

  // Paid / store links from the OP and the OP's own later posts.
  const otherLinks = [];
  for (const r of rows) {
    if (!r.isOP && !(_opUsername && r.username === _opUsername)) continue;
    for (const o of r.otherLinks || []) {
      if (!otherLinks.some((x) => x.url === o.url)) otherLinks.push({ ...o, post: r.postNumber });
    }
  }

  // Dedup helpers
  function dedupArr(arr, key = "url") {
    const seen = new Set();
    return arr.filter(item => { if (seen.has(item[key])) return false; seen.add(item[key]); return true; });
  }

  // Collection mode: only when 2+ sections are works of their own (see
  // _isCollectionLayout). Multiple video URLs within the SAME section are
  // mirrors (same video, different hosts), not separate content. Posts with
  // 1 video section + multiple script sections stay in single mode so
  // everything becomes ONE pair.
  if (sections.length >= 2) {
    if (_isCollectionLayout(sections)) {
      const cVideos = dedupArr(commentVideos);
      const cScripts = dedupArr(commentScripts);
      return {
        mode: "collection",
        title,
        opUsername: _opUsername,
        sections,
        commentVideos: cVideos,
        commentScripts: cScripts,
        commentGroups: _buildCommentGroups(perPost, cVideos, cScripts),
        otherLinks,
      };
    }
    // Single video (or no video) across sections → flatten to single mode
  }

  // Single mode: build flat arrays for probing + auto-group assignments.
  // Each item is tagged with `autoGroup` ("Main" / "Alt 1" / ...) derived
  // from per-post sub-groups. The Main group always exists even when the
  // OP post has no parseable content (rare).
  const autoGroups = [{ name: "Main", sourceLabel: "OP" }];
  let altCounter = 0;
  const allVideos = [];
  const allScripts = [];

  function _label(p) {
    return p.isOP ? "OP" : `#${p.postNumber}${p.username ? ` @${p.username}` : ""}`;
  }

  for (const p of perPost) {
    for (let i = 0; i < p.subGroups.length; i++) {
      const sg = p.subGroups[i];
      let groupName;
      // OP content all lands in Main — multiple videos in the OP are
      // distinct works, not Alt variants, so don't scatter them into
      // Alt 1/2/3. The user groups manually if needed, and the backend
      // auto-splits genuinely distinct works into separate pairs on send.
      // Only other posts (comments) become Alt groups — an alternate
      // script posted by someone else is a real "alt".
      if (p.isOP) {
        groupName = "Main";
      } else {
        altCounter += 1;
        groupName = `Alt ${altCounter}`;
        autoGroups.push({ name: groupName, sourceLabel: _label(p), username: p.username || "",
                          excerpt: p.excerpt || "" });
      }
      for (const v of sg.videos) allVideos.push({ ...v, autoGroup: groupName });
      for (const s of sg.scripts) allScripts.push({ ...s, autoGroup: groupName });
    }
  }

  // Fall back: nothing parsed from OP cooked but sections existed (rare)
  if (allVideos.length === 0 && allScripts.length === 0) {
    if (sections.length >= 1) {
      for (const s of sections) {
        for (const v of s.videos) allVideos.push({ ...v, autoGroup: "Main" });
        for (const x of s.scripts) allScripts.push({ ...x, autoGroup: "Main" });
      }
    } else if (opCooked) {
      const { videos, scripts } = extractLinksFromElement(opCooked, true);
      for (const v of videos) allVideos.push({ ...v, autoGroup: "Main" });
      for (const s of scripts) allScripts.push({ ...s, autoGroup: "Main" });
    }
  }

  const dedupedVideos = dedupArr(allVideos);
  const dedupedScripts = dedupArr(allScripts);
  dedupedVideos.sort((a, b) => a.priority - b.priority);
  dedupedScripts.sort((a, b) => {
    if (a.source === "OP" && b.source !== "OP") return -1;
    if (a.source !== "OP" && b.source === "OP") return 1;
    return 0;
  });

  // Prune Alt entries that ended up with no items after dedup
  const usedGroups = new Set([
    ...dedupedVideos.map((v) => v.autoGroup),
    ...dedupedScripts.map((s) => s.autoGroup),
  ]);
  usedGroups.add("Main"); // Main always present
  const liveAutoGroups = autoGroups.filter((g) => usedGroups.has(g.name));

  return {
    mode: "single",
    title,
    opUsername: _opUsername,
    videos: dedupedVideos,
    scripts: dedupedScripts,
    autoGroups: liveAutoGroups,
    otherLinks,
  };
}

// ─── Messaging helpers (works in both Chrome extension and QWebEngine) ───

// Wait for QWebChannel bridge if we're in embedded mode (qt.webChannelTransport exists)
function _waitForBridge() {
  if (window.funpairdlBridge) return Promise.resolve();
  if (typeof qt === "undefined") return Promise.resolve(); // Chrome extension, no bridge needed
  // QWebEngine: bridge script runs at DocumentCreation but QWebChannel init is async
  return new Promise((resolve) => {
    window.addEventListener("funpairdl-bridge-ready", resolve, { once: true });
    // Safety timeout
    setTimeout(resolve, 3000);
  });
}

function _sendMsg(type, data) {
  if (window.funpairdlBridge) {
    return window.funpairdlBridge.sendMessage(type, data);
  }
  // In QWebEngine but bridge not ready yet — wait for it
  if (typeof qt !== "undefined") {
    return _waitForBridge().then(() => {
      if (window.funpairdlBridge) return window.funpairdlBridge.sendMessage(type, data);
      return { _error: "Bridge not available" };
    });
  }
  // Chrome extension fallback
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type, ...data }, (response) => {
        if (chrome.runtime.lastError) resolve({ _error: chrome.runtime.lastError.message });
        else resolve(response || {});
      });
    } catch (e) { resolve({ _error: e.message }); }
  });
}

async function resolveShortUrl(url) {
  if (!url.includes("discuss.eroscripts.com/uploads/short-url/")) return url;

  // Resolve in-browser via fetch() to avoid Discourse auth-token rotation.
  // When aiohttp sends the _t cookie, Discourse rotates the token server-side
  // and returns the new one in Set-Cookie — but aiohttp discards it, leaving
  // the browser with a stale token that eventually gets invalidated (logout).
  // Using the browser's fetch() keeps cookie rotation in sync.
  // Light requests (a redirect to the CDN): a shorter spacing in the gate.
  try {
    const resp = await forumFetch(url, {
      method: "HEAD",
      credentials: "same-origin",
      redirect: "follow",
      minGap: _SHORT_URL_GAP_MS,
    });
    if (resp.ok && resp.url !== url) {
      console.log("FunPairDL: Resolved (in-browser)", url, "->", resp.url);
      return resp.url;
    }
  } catch (e) {
    console.debug("FunPairDL: In-browser resolve failed, trying backend:", e);
  }

  // Fallback: backend resolve (extension mode or fetch() blocked)
  const response = await _sendMsg("resolve-url", { url });
  if (response && response.success) {
    console.log("FunPairDL: Resolved (backend)", url, "->", response.finalUrl);
    return response.finalUrl;
  }
  console.warn("FunPairDL: Failed to resolve", url, response);
  return url;
}

async function resolveAllUrls(urls) {
  return Promise.all(urls.map(resolveShortUrl));
}

// ─── Probe throttle + cache (audit [7], client side) ───
// setupProbing used to fire one probe per link all at once (30+ concurrent
// bridge→backend round trips per panel open) and nothing was reused across
// panel opens. Cap concurrency at 4 and cache successful results module-wide
// keyed by URL, so re-opening the panel (or the same link in another section)
// reuses the earlier answer instead of re-probing.
const _PROBE_MAX_CONCURRENT = 4;
const _PROBE_CACHE_MAX = 500;
// Tabs live for days, so a lifetime cache would serve stale metadata (a file
// re-uploaded to a new size/name). Entries older than this count as misses; the
// backend's own 600 s cache absorbs the re-probe cost.
const _PROBE_CACHE_TTL_MS = 30 * 60 * 1000;
// One automatic re-probe after a failure (see setupProbing._retryLater).
const PROBE_RETRY_DELAY_MS = 6000;
const _probeCache = new Map();     // url → { ts, value } successful probe response
const _probeInflight = new Map();  // url → pending Promise (dedup concurrent)
const _probeSizeByUrl = new Map(); // url → { ts, value } probed byte size (send-pair "sizes")
const _probeErrors = new Map();    // url → why its last probe failed ("Unsupported URL", "Status 404")
let _probeActive = 0;
const _probeWaiters = [];

function _probeAcquire() {
  if (_probeActive < _PROBE_MAX_CONCURRENT) {
    _probeActive += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => _probeWaiters.push(resolve));
}

function _probeRelease() {
  const next = _probeWaiters.shift();
  if (next) next(); // hand the slot straight to the next waiter
  else _probeActive -= 1;
}

// Remember every byte size a probe reveals (the link itself and any bundle
// member files) so send-time can pass them to the backend as `sizes`.
function _recordProbeSizes(url, info) {
  if (!info) return;
  const now = Date.now();
  if (typeof info.size === "number" && info.size > 0) {
    _probeSizeByUrl.set(url, { ts: now, value: Math.floor(info.size) });
  }
  for (const f of (info.files || [])) {
    if (f && f.url && typeof f.size === "number" && f.size > 0) {
      _probeSizeByUrl.set(f.url, { ts: now, value: Math.floor(f.size) });
    }
  }
  while (_probeSizeByUrl.size > 2000) {
    _probeSizeByUrl.delete(_probeSizeByUrl.keys().next().value);
  }
}

// Probed byte size for a single URL, honouring the TTL (stale → drop + 0).
function _probeSizeEntry(url) {
  const e = _probeSizeByUrl.get(url);
  if (!e) return 0;
  if (Date.now() - e.ts >= _PROBE_CACHE_TTL_MS) { _probeSizeByUrl.delete(url); return 0; }
  return e.value > 0 ? e.value : 0;
}

// Probed byte size known for a link, keyed by either the original or the
// resolved URL. Returns 0 when unknown.
function _probedSizeFor(originalUrl, resolvedUrl) {
  return _probeSizeEntry(originalUrl) || _probeSizeEntry(resolvedUrl) || 0;
}

async function _probeOnce(url) {
  await _probeAcquire();
  try {
    const response = await _sendMsg("probe-url", { url });
    if (!response || !response.success) {
      if (response && response.error) _probeErrors.set(url, String(response.error));
      return null;
    }
    _probeErrors.delete(url);
    _recordProbeSizes(url, response);
    // Only cache results that carried something useful — failures may be
    // transient and should be retried on the next panel open.
    if (response.size || response.filename ||
        (response.files && response.files.length) ||
        (response.formats && response.formats.length)) {
      _probeCache.set(url, { ts: Date.now(), value: response });
      while (_probeCache.size > _PROBE_CACHE_MAX) {
        _probeCache.delete(_probeCache.keys().next().value);
      }
    }
    return response;
  } catch (e) {
    return null;
  } finally {
    _probeRelease();
  }
}

async function probeUrl(url) {
  // All probing goes through the backend /probe endpoint,
  // which dynamically handles GoFile wt tokens, MEGA crypto, etc.
  const cached = _probeCache.get(url);
  if (cached) {
    if (Date.now() - cached.ts < _PROBE_CACHE_TTL_MS) return cached.value;
    _probeCache.delete(url); // stale → re-probe
  }
  const inflight = _probeInflight.get(url);
  if (inflight) return inflight;
  const p = _probeOnce(url);
  _probeInflight.set(url, p);
  try {
    return await p;
  } finally {
    _probeInflight.delete(url);
  }
}

async function sendPairToServer(data) {
  const payload = {
    name: data.title,
    preferred_resolution: data.preferredResolution || "best",
    auto_rename: data.autoRename !== false,
  };
  // Where this was sent from — the backend's topic index turns it into the
  // "已下載" badge on the forum's topic lists.
  if (data.sourceUrl) payload.source_url = data.sourceUrl;
  // The post's paid / store links, for the work's funlib.json.
  if (data.otherLinks && data.otherLinks.length > 0) {
    payload.other_links = data.otherLinks.map((o) => ({
      url: o.url, label: o.label || "", note: o.note || "", host: o.host || "",
    }));
  }
  if (data.groups && data.groups.length > 0) {
    // New grouped payload — backend uses this to lay out Main/Alt folders
    payload.groups = data.groups.map((g) => ({
      name: g.name,
      video_urls: g.videoUrls || [],
      script_urls: g.scriptUrls || [],
      script_authors: g.scriptAuthors || {},
      filenames: g.filenames || {},
      set_labels: g.setLabels || {},  // script url → label of its set (_labelRepeatedScripts)
      sizes: g.sizes || {},   // probed byte sizes {url: bytes}, >0 only
      bundle_plan: g.bundlePlan || {},  // bundle file url → sub-group label
      alternates: g.alternates || {},   // chosen video url → fallback urls
      durations: g.durations || {},     // probed lengths {url: seconds}
      inherit_multi_axis: g.inheritMultiAxis !== false,
      display_name: (g.displayName || "").trim(),
    }));
  } else {
    payload.video_urls = data.videoUrls || [];
    payload.script_urls = data.scriptUrls || [];
    if (data.bundlePlan && Object.keys(data.bundlePlan).length > 0) payload.bundle_plan = data.bundlePlan;
    if (data.scriptAuthors && Object.keys(data.scriptAuthors).length > 0) {
      payload.script_authors = data.scriptAuthors;
    }
    if (data.filenames && Object.keys(data.filenames).length > 0) {
      payload.filenames = data.filenames;
    }
    if (data.sizes && Object.keys(data.sizes).length > 0) {
      payload.sizes = data.sizes;
    }
    if (data.alternates && Object.keys(data.alternates).length > 0) {
      payload.alternates = data.alternates;
    }
  }
  // The library already holds the video: download into that work's folder.
  if (data.mergeInto) payload.merge_into = data.mergeInto;
  // In embedded mode, send data directly; in extension, wrap in "data" field
  if (window.funpairdlBridge) {
    return await _sendMsg("send-pair", payload);
  }
  return await _sendMsg("send-pair", { data: payload });
}

async function checkServer() {
  try {
    const response = await _sendMsg("check-status", {});
    return !!(response && response.online);
  } catch (e) { return false; }
}

// ─── Panel UI: shared rendering helpers ───

// A drag handle is only rendered in single mode (where groups exist to drop
// into). Collection-mode sections have no group bodies, so dragging is moot.
function _dragHandleHTML(withHandle) {
  return withHandle
    ? `<span class="funpairdl-drag-handle" draggable="true" title="拖曳到其他群組(按住 Ctrl 或 Shift 拖曳可把勾選的列一起帶走)">⠿</span>`
    : "";
}

// Host tag pinned to the right of a row. The row's main text starts as the
// host label but showProbeExtras() swaps it for the probed filename, so
// without this tag the source vanishes once a probe lands.
function _sourceTagHTML(url, label) {
  let text = (label || "").trim();
  if (!text) {
    try { text = new URL(url).hostname.replace("www.", ""); } catch (e) {}
  }
  return text ? `<span class="funpairdl-tag-source">${escapeAttr(text)}</span>` : "";
}

function renderVideoItem(v, idx, namePrefix, checked, withHandle = false) {
  const badge = v.source === "OP" ? "OP" : "Comment";
  const badgeClass = v.source === "OP" ? "funpairdl-badge-op" : "funpairdl-badge-comment";
  const bundleTag = v.isBundle ? '<span class="funpairdl-tag-bundle">Bundle</span>' : "";
  return `
    <label class="funpairdl-item" title="${escapeAttr(v.url)}" data-key="${namePrefix}-${idx}" data-kind="video" data-index="${idx}">
      ${_dragHandleHTML(withHandle)}
      <input type="checkbox" name="${namePrefix}" value="${idx}" ${checked ? "checked" : ""}>
      <span class="funpairdl-badge ${badgeClass}">${badge}</span>
      <span class="funpairdl-label">${escapeAttr(v.label)}</span>
      ${_noteHTML(v.note)}
      ${bundleTag}
      <span class="funpairdl-size" data-probe="${namePrefix}-${idx}"></span>
      ${_sourceTagHTML(v.url, v.label)}
      <span class="funpairdl-priority">P${Math.floor(v.priority)}</span>
    </label>`;
}

function renderScriptItem(s, idx, namePrefix, checked, withHandle = false) {
  const badge = s.source === "OP" ? "OP" : "Comment";
  const badgeClass = s.source === "OP" ? "funpairdl-badge-op" : "funpairdl-badge-comment";
  let axisTag = "";
  if (s.axis && s.axis !== "main") axisTag = `<span class="funpairdl-tag-axis">${s.axis}</span>`;
  else if (s.axis === "main") axisTag = `<span class="funpairdl-tag-main">main</span>`;
  const externalTag = s.isExternal ? '<span class="funpairdl-tag-external">External</span>' : "";
  const safe = escapeAttr(s.filename);
  return `
    <label class="funpairdl-item" title="${safe}" data-key="${namePrefix}-${idx}" data-kind="script" data-index="${idx}">
      ${_dragHandleHTML(withHandle)}
      <input type="checkbox" name="${namePrefix}" value="${idx}" ${checked ? "checked" : ""}>
      <span class="funpairdl-badge ${badgeClass}">${badge}</span>
      <span class="funpairdl-label">${safe}</span>
      ${_noteHTML(s.note)}
      ${axisTag}${externalTag}
      <span class="funpairdl-size" data-probe="${namePrefix}-${idx}"></span>
      ${s.isExternal ? _sourceTagHTML(s.url, getVideoLabel(s.url)) : ""}
    </label>`;
}

// ─── Group state & manipulation (single mode only) ───

/**
 * Map a group's zero-based index to the on-disk subfolder suffix that
 * matches the backend convention (`Main` → root, first Alt → `.alt/`,
 * subsequent → `.alt1/`, `.alt2/`, ...). Used purely for the UI preview
 * shown in the group header; the backend computes its own suffix from
 * the Pair's group ordering at organize time.
 */
function _altFolderLabel(groupIdx) {
  if (groupIdx === 0) return "(root)";
  return groupIdx === 1 ? ".alt/" : `.alt${groupIdx - 1}/`;
}

/**
 * Pull a meaningful default stem out of a funscript filename. Strips the
 * common EroScripts "Iwara - " / "Source video - " prefixes and the
 * trailing `[hash] [Source]` brackets that aren't part of the actual
 * scene name. Returns "" if nothing usable is left.
 */
function _cleanScriptStem(filename) {
  if (!filename) return "";
  let s = filename.replace(/\.funscript$/i, "");
  // Strip known axis suffix
  s = s.replace(/\.([a-zA-Z][a-zA-Z0-9]{1,30})$/, (match, axis) => {
    return AXIS_SUFFIXES.includes(axis) || AXIS_SUFFIXES.includes(axis.toLowerCase())
      ? "" : match;
  });
  // Drop common provider prefix like "Iwara - " / "Source - "
  s = s.replace(/^\s*(?:iwara|source(?:\s*video)?)\s*[-—–]\s*/i, "");
  // Drop trailing bracketed iwara IDs and labels like " [AbCdEfGhIjKlMn] [Source]"
  s = s.replace(/\s*[\[(][^\])]{4,40}[\])]\s*/g, " ");
  return s.trim();
}

/** Derive an initial display name for an Alt group from its items. */
function _deriveAltDisplayName(parsed, groupName) {
  // Main's own name tells the Alt apart from nothing (an OP's re-upload
  // under the same file name), and a hash name ("0f3e9a7c…c5d6") names
  // nothing: neither is a label — the backend falls back to the scripter.
  const mainStems = new Set(parsed.scripts
    .filter((s) => (s.autoGroup || "Main") === "Main")
    .map((s) => _cleanScriptStem(s.filename).toLowerCase()));
  for (let i = 0; i < parsed.scripts.length; i++) {
    if ((parsed.scripts[i].autoGroup || "Main") !== groupName) continue;
    const stem = _cleanScriptStem(parsed.scripts[i].filename);
    if (!stem || mainStems.has(stem.toLowerCase()) || _isHashName(stem)) continue;
    return stem;
  }
  return "";
}

// A name that is only a hex digest or a long number ("0f3e9a7c21b84d5e…",
// "1719834234"): an upload's hash, not a title.
function _isHashName(stem) {
  return /^(?:[0-9a-f]{16,}|\d{8,})$/i.test(String(stem || "").trim());
}

/** Build initial group state from auto-detected groups in `parsed`. */
function _initGroupState(parsed) {
  if (parsed.groupState) return;
  const groups = (parsed.autoGroups || [{ name: "Main", sourceLabel: "OP" }])
    .map((g) => g.name);
  if (!groups.includes("Main")) groups.unshift("Main");
  const inheritAxes = {};
  const altNames = {};
  for (const g of groups) {
    if (g === "Main") continue;
    inheritAxes[g] = true;
    altNames[g] = _deriveAltDisplayName(parsed, g);
  }
  const sourceLabels = {};
  for (const g of (parsed.autoGroups || [])) sourceLabels[g.name] = g.sourceLabel;
  const itemGroup = {};
  parsed.videos.forEach((v, i) => { itemGroup[`video-${i}`] = v.autoGroup || "Main"; });
  parsed.scripts.forEach((s, i) => { itemGroup[`script-${i}`] = s.autoGroup || "Main"; });
  parsed.groupState = { groups, inheritAxes, sourceLabels, itemGroup, altNames };
}

/** All current group names (used to populate per-item dropdowns). */
function _groupOptionsHTML(currentGroup, allGroups) {
  let html = "";
  for (const g of allGroups) {
    html += `<option value="${g}" ${g === currentGroup ? "selected" : ""}>${g}</option>`;
  }
  html += `<option value="__new__">+ 新 Alt</option>`;
  return html;
}

/** Update the inheritance preview line under each Alt group. */
function _updateInheritancePreviews(panel, parsed) {
  // Determine Main's axes (non-main canonical) from current group state.
  const mainAxes = [];
  parsed.scripts.forEach((s, i) => {
    if (parsed.groupState.itemGroup[`script-${i}`] !== "Main") return;
    if (!s.axis || s.axis === "main") return;
    if (!mainAxes.includes(s.axis)) mainAxes.push(s.axis);
  });

  for (const g of parsed.groupState.groups) {
    if (g === "Main") continue;
    const previewEl = panel.querySelector(`.funpairdl-inherit-preview[data-group="${g}"]`);
    if (!previewEl) continue;
    const inherit = parsed.groupState.inheritAxes[g] !== false;
    if (!inherit || mainAxes.length === 0) {
      previewEl.textContent = "";
      continue;
    }
    // Which axes are already in this Alt group?
    const altAxes = new Set();
    parsed.scripts.forEach((s, i) => {
      if (parsed.groupState.itemGroup[`script-${i}`] !== g) return;
      if (s.axis && s.axis !== "main") altAxes.add(s.axis);
    });
    const willInherit = mainAxes.filter((a) => !altAxes.has(a));
    if (willInherit.length === 0) {
      previewEl.textContent = "";
      continue;
    }
    previewEl.textContent = `─ hardlink 自 Main: ${willInherit.join(", ")}`;
  }
}

/**
 * If a bundle dropdown is sitting next to `item`, return it so callers
 * can move the pair together (otherwise it would orphan when the item
 * is moved to a different group body).
 */
function _itemBundleDropdown(item) {
  const sib = item.nextElementSibling;
  return (sib && sib.classList.contains("funpairdl-bundle-files")) ? sib : null;
}

function _moveItemToGroup(panel, parsed, item, targetGroup) {
  parsed.groupState.itemGroup[item.dataset.key] = targetGroup;
  const body = panel.querySelector(`.funpairdl-group-body[data-group="${targetGroup}"]`);
  if (!body) return;
  const dropdown = _itemBundleDropdown(item);
  body.appendChild(item);
  if (dropdown) body.appendChild(dropdown);
  // Keep the per-item dropdown in sync so a drag-move (or any other caller)
  // leaves the row's selector showing the group it now lives in.
  const sel = item.querySelector(".funpairdl-item-group-select");
  if (sel && sel.value !== targetGroup) sel.value = targetGroup;
  // Main's membership changed → the pairing preview must follow.
  _scheduleWorkPlan(panel, parsed);
}

/** Re-render all group blocks (called on add/remove group). */
function _rerenderGroupBlocks(panel, parsed) {
  // Preserve item DOM nodes (with their probe results + bundle dropdowns)
  // by detaching them as (item, dropdown?) pairs and re-attaching after
  // the skeleton is rebuilt.
  const pairs = [];
  panel.querySelectorAll(".funpairdl-item[data-key]").forEach((it) => {
    pairs.push([it, _itemBundleDropdown(it)]);
  });
  for (const [it, dd] of pairs) { it.remove(); if (dd) dd.remove(); }

  const wrap = panel.querySelector(".funpairdl-groups-root");
  wrap.outerHTML = _buildGroupsRootHTML(parsed);

  const root = panel.querySelector(".funpairdl-groups-root");
  for (const [it, dd] of pairs) {
    const key = it.dataset.key;
    const target = parsed.groupState.itemGroup[key] || "Main";
    const body = root.querySelector(`.funpairdl-group-body[data-group="${target}"]`);
    if (!body) continue;
    // Refresh the per-item group dropdown options so it lists
    // newly-added groups too.
    const sel = it.querySelector(".funpairdl-item-group-select");
    if (sel) sel.innerHTML = _groupOptionsHTML(target, parsed.groupState.groups);
    body.appendChild(it);
    if (dd) body.appendChild(dd);
  }

  _attachGroupBlockEvents(panel, parsed);
  _updateInheritancePreviews(panel, parsed);
  // The pairing preview lived inside Main's block, which was just rebuilt.
  _scheduleWorkPlan(panel, parsed);
}

// Kept as an alias for the shared attribute escaper defined at the top.
function _escAttr(s) {
  return escapeAttr(s);
}

/**
 * Front-end preview of the on-disk file name for a given Alt — kept in
 * sync with the backend rule (flat layout: `<work> (<Label>).funscript`,
 * Label = the group's name, else its scripter, else "Alt"; brackets and
 * path characters are dropped). Purely for showing the user the name.
 */
function _altFolderPreview(parsed, slotIdx, groupName) {
  if (groupName === "Main") return "(主版本)";
  const raw = (parsed.groupState.altNames[groupName] || "");
  const name = raw.replace(/[()\[\]{}（）【】<>:"/\\|?*]/g, " ").replace(/\s+/g, " ").trim();
  const base = (parsed.title || "Untitled").trim();
  return `${base} (${name || "Alt"}).funscript`;
}

function _buildGroupsRootHTML(parsed) {
  const { groups, inheritAxes, sourceLabels, altNames } = parsed.groupState;
  let html = `<div class="funpairdl-groups-root">`;
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    const isMain = g === "Main";
    const folder = _altFolderPreview(parsed, gi, g);
    const src = sourceLabels[g] ? `<span class="funpairdl-group-source">${_escAttr(sourceLabels[g])}</span>` : "";
    const excerpt = isMain ? "" : (((parsed.autoGroups || []).find((x) => x.name === g) || {}).excerpt || "");
    const nameInput = isMain ? "" : `
      <input type="text" class="funpairdl-alt-name-input" data-group="${g}"
             placeholder="Alt 名稱" value="${_escAttr(altNames[g] || "")}">`;
    const inheritToggle = isMain ? "" : `
      <label class="funpairdl-inherit-toggle">
        <input type="checkbox" class="funpairdl-inherit-cb" data-group="${g}" ${inheritAxes[g] !== false ? "checked" : ""}>
        繼承 Main 多軸
      </label>`;
    const removeBtn = isMain ? "" : `<button class="funpairdl-group-remove" data-group="${g}" title="解散此群組,項目併回 Main" type="button">✕</button>`;
    html += `<div class="funpairdl-group-block" data-group="${g}">
      <div class="funpairdl-group-header">
        <span class="funpairdl-group-name">▾ ${g}</span>
        ${nameInput}
        <span class="funpairdl-alt-folder-preview" data-group="${g}">${_escAttr(folder)}</span>
        ${src}
        ${inheritToggle}
        ${removeBtn}
      </div>
      ${_excerptHTML(excerpt)}
      <div class="funpairdl-group-body" data-group="${g}"></div>
      <div class="funpairdl-inherit-preview" data-group="${g}"></div>
    </div>`;
  }
  html += `<div class="funpairdl-group-controls">
    <button id="funpairdl-add-alt" class="funpairdl-add-alt-btn" type="button">+ 新增 Alt 群組</button>
  </div></div>`;
  return html;
}

function _refreshAltFolderPreviews(panel, parsed) {
  parsed.groupState.groups.forEach((g, gi) => {
    const el = panel.querySelector(`.funpairdl-alt-folder-preview[data-group="${g}"]`);
    if (el) el.textContent = _altFolderPreview(parsed, gi, g);
  });
}

function _nextAltName(parsed) {
  // Find the smallest positive N not yet in use as "Alt N".
  const used = new Set();
  for (const g of parsed.groupState.groups) {
    const m = g.match(/^Alt\s+(\d+)$/i);
    if (m) used.add(parseInt(m[1]));
  }
  let n = 1;
  while (used.has(n)) n += 1;
  return `Alt ${n}`;
}

// Per-item group dropdown. Item nodes survive a rebuild of the group
// blocks, so each select is wired once.
function _wireItemGroupSelect(panel, parsed, sel) {
  if (sel._fpdlWired) return;
  sel._fpdlWired = true;
  sel.addEventListener("change", (e) => {
    e.stopPropagation();
    const item = sel.closest(".funpairdl-item");
    if (!item) return;
    let target = sel.value;
    if (target === "__new__") {
      target = _nextAltName(parsed);
      parsed.groupState.groups.push(target);
      parsed.groupState.inheritAxes[target] = true;
      parsed.groupState.sourceLabels[target] = "manual";
      parsed.groupState.altNames[target] = "";
      parsed.groupState.itemGroup[item.dataset.key] = target;
      _rerenderGroupBlocks(panel, parsed);
      return;
    }
    _moveItemToGroup(panel, parsed, item, target);
    _updateInheritancePreviews(panel, parsed);
  });
  // Prevent label click on the select from toggling the checkbox
  sel.addEventListener("click", (e) => e.stopPropagation());
  sel.addEventListener("mousedown", (e) => e.stopPropagation());
}

function _attachGroupBlockEvents(panel, parsed) {
  panel.querySelectorAll(".funpairdl-item-group-select")
    .forEach((sel) => _wireItemGroupSelect(panel, parsed, sel));

  // Inherit toggle
  panel.querySelectorAll(".funpairdl-inherit-cb").forEach((cb) => {
    cb.addEventListener("change", () => {
      parsed.groupState.inheritAxes[cb.dataset.group] = cb.checked;
      _updateInheritancePreviews(panel, parsed);
    });
  });

  // Alt name input → live update folder preview
  panel.querySelectorAll(".funpairdl-alt-name-input").forEach((inp) => {
    inp.addEventListener("input", () => {
      parsed.groupState.altNames[inp.dataset.group] = inp.value;
      _refreshAltFolderPreviews(panel, parsed);
    });
    // Don't let label clicks toggle nearby checkboxes
    inp.addEventListener("click", (e) => e.stopPropagation());
  });

  // Remove group → fold items back into Main
  panel.querySelectorAll(".funpairdl-group-remove").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const target = btn.dataset.group;
      const idx = parsed.groupState.groups.indexOf(target);
      if (idx <= 0) return; // Main can't be removed
      parsed.groupState.groups.splice(idx, 1);
      delete parsed.groupState.inheritAxes[target];
      delete parsed.groupState.sourceLabels[target];
      if (parsed.groupState.altNames) delete parsed.groupState.altNames[target];
      for (const k of Object.keys(parsed.groupState.itemGroup)) {
        if (parsed.groupState.itemGroup[k] === target) {
          parsed.groupState.itemGroup[k] = "Main";
        }
      }
      _rerenderGroupBlocks(panel, parsed);
    });
  });

  // Add new Alt group
  const addBtn = panel.querySelector("#funpairdl-add-alt");
  if (addBtn) {
    addBtn.addEventListener("click", () => {
      const name = _nextAltName(parsed);
      parsed.groupState.groups.push(name);
      parsed.groupState.inheritAxes[name] = true;
      parsed.groupState.sourceLabels[name] = "manual";
      parsed.groupState.altNames[name] = "";
      _rerenderGroupBlocks(panel, parsed);
    });
  }
}

// ─── Panel UI: Single mode ───

function buildSinglePanelHTML(parsed) {
  // Initialise group state from the parser's auto-detected layout.
  // The actual <label> items are injected later (see populateSingleItems)
  // so each one is created exactly once — that keeps probe results and
  // checkbox state intact when the user adds/removes Alt groups.
  _initGroupState(parsed);

  if (parsed.videos.length === 0 && parsed.scripts.length === 0) {
    return `<div class="funpairdl-empty">No video or script links found</div>`;
  }

  const toolbar = `<div class="funpairdl-collection-toolbar">
    <label class="funpairdl-item funpairdl-select-all">
      <input type="checkbox" id="funpairdl-select-all" checked>
      <span class="funpairdl-label" style="font-weight:700">全選 / 全不選</span>
    </label>
  </div>`;
  return toolbar + _buildGroupsRootHTML(parsed) + _panelExtrasHTML(parsed);
}

/**
 * Inject all <label> items into their assigned group bodies, attaching
 * a per-item group dropdown. Called once after the panel HTML is in the
 * DOM; subsequent group changes move existing nodes around rather than
 * recreating them.
 */
function populateSingleItems(panel, parsed) {
  const root = panel.querySelector(".funpairdl-groups-root");
  if (!root) return;

  const allGroups = parsed.groupState.groups;

  function _injectItem(html, key) {
    const tmp = document.createElement("div");
    tmp.innerHTML = html.trim();
    const node = tmp.firstElementChild;
    // Append the group dropdown inside the label. <select> inside <label>
    // does not forward clicks to the checkbox, so this is safe.
    const select = document.createElement("select");
    select.className = "funpairdl-item-group-select";
    select.innerHTML = _groupOptionsHTML(parsed.groupState.itemGroup[key] || "Main", allGroups);
    node.appendChild(select);
    return node;
  }

  parsed.videos.forEach((v, i) => {
    const key = `video-${i}`;
    const node = _injectItem(renderVideoItem(v, i, "video", true, true), key);
    const target = parsed.groupState.itemGroup[key] || "Main";
    const body = root.querySelector(`.funpairdl-group-body[data-group="${target}"]`);
    if (body) body.appendChild(node);
  });

  parsed.scripts.forEach((s, i) => {
    const key = `script-${i}`;
    const node = _injectItem(renderScriptItem(s, i, "script", true, true), key);
    const target = parsed.groupState.itemGroup[key] || "Main";
    const body = root.querySelector(`.funpairdl-group-body[data-group="${target}"]`);
    if (body) body.appendChild(node);
  });

  _attachGroupBlockEvents(panel, parsed);
  _updateInheritancePreviews(panel, parsed);
  _loadSendPrefs().then((p) => _applyAuthorPolicy(panel, parsed, _currentPrefs(p)));
}

// ─── Panel UI: Collection mode ───

function buildCollectionPanelHTML(parsed) {
  let html = "";

  // Select All / None
  html += `<div class="funpairdl-collection-toolbar">
    <label class="funpairdl-item funpairdl-select-all">
      <input type="checkbox" id="funpairdl-select-all" checked>
      <span class="funpairdl-label" style="font-weight:700">Select All (${parsed.sections.length} sections)</span>
    </label>
    <button id="funpairdl-add-section" class="funpairdl-add-alt-btn funpairdl-add-section-btn" type="button"
            title="建立一個空群組;把列拖進去,送出時就是獨立的一組">+ 新增群組</button>
    <button id="funpairdl-reset-layout" class="funpairdl-add-alt-btn funpairdl-add-section-btn" type="button"
            title="把所有列送回解析出的原段落,並移除自建群組">還原編排</button>
  </div>`;

  parsed.sections.forEach((section, si) => {
    const vCount = section.videos.length;
    const sCount = section.scripts.length;
    const summary = [vCount ? `${vCount}V` : "", sCount ? `${sCount}S` : ""].filter(Boolean).join(" + ");

    html += `<div class="funpairdl-section-group" data-section="${si}">
      <div class="funpairdl-section-header">
        <input type="checkbox" class="funpairdl-section-cb" data-section="${si}" checked>
        <span class="funpairdl-section-toggle" data-section="${si}">▸</span>
        <span class="funpairdl-section-name">${escapeAttr(section.name)}</span>
        <span class="funpairdl-section-count">${summary}</span>
      </div>
      <div class="funpairdl-section-body" style="display:none">`;

    // Rows carry a grip in collection mode too: sections are only as good
    // as the OP's headings, so the user can drag a script (or video) into
    // the section it really belongs to before sending.
    if (vCount > 0) {
      html += `<div class="funpairdl-subsection-title">Videos</div>`;
      section.videos.forEach((v, vi) => {
        html += renderVideoItem(v, vi, `sv-${si}`, vi === 0, true);
      });
    }
    if (sCount > 0) {
      // Group scripts by author
      const authorGroups = new Map();
      section.scripts.forEach((s, idx) => {
        const key = s.author || "";
        if (!authorGroups.has(key)) authorGroups.set(key, []);
        authorGroups.get(key).push({ s, idx });
      });
      const hasMultipleAuthors = authorGroups.size > 1 ||
        (authorGroups.size === 1 && !authorGroups.has(""));

      if (hasMultipleAuthors) {
        html += `<div class="funpairdl-subsection-title">Scripts</div>`;
        let isFirstAuthor = true;
        for (const [author, items] of authorGroups) {
          const authorDisplay = author || "Unknown";
          const escapedAuthor = escapeAttr(authorDisplay);
          html += `<div class="funpairdl-author-group">
            <div class="funpairdl-author-header">
              <span class="funpairdl-author-name">${escapedAuthor}</span>
              <span class="funpairdl-author-count">${items.length} scripts</span>
            </div>`;
          items.forEach(({ s, idx }) => {
            html += renderScriptItem(s, idx, `ss-${si}`, isFirstAuthor, true);
          });
          html += `</div>`;
          isFirstAuthor = false;
        }
      } else {
        html += `<div class="funpairdl-subsection-title">Scripts</div>`;
        section.scripts.forEach((s, si2) => {
          html += renderScriptItem(s, si2, `ss-${si}`, true, true);
        });
      }
    }

    html += `</div></div>`;
  });

  // Comment posts: one section per in-post pairing, unchecked by default.
  // Row keys stay "cv-N"/"cs-N" (indices into the flat comment arrays).
  for (const g of (parsed.commentGroups || [])) {
    let body = "";
    if (g.videos.length > 0) {
      body += `<div class="funpairdl-subsection-title">Videos</div>`;
      for (const i of g.videos) body += renderVideoItem(parsed.commentVideos[i], i, "cv", false, true);
    }
    if (g.scripts.length > 0) {
      body += `<div class="funpairdl-subsection-title">Scripts</div>`;
      for (const i of g.scripts) body += renderScriptItem(parsed.commentScripts[i], i, "cs", false, true);
    }
    html += _collectionGroupHTML(
      g.id, escapeAttr(g.name || g.label), g.name ? escapeAttr(g.label) : "",
      `${g.videos.length}V + ${g.scripts.length}S`, _excerptHTML(g.excerpt) + body, false, {});
  }

  return html + _panelExtrasHTML(parsed);
}

// One collapsible section block. `opts.editable` renders the name as a text
// input (user-created groups), `opts.removable` adds a ✕, `opts.open`
// starts it expanded.
function _collectionGroupHTML(id, titleHtml, subLabelHtml, countText, bodyHtml, checked, opts) {
  const o = opts || {};
  const nameCell = o.editable
    ? `<input type="text" class="funpairdl-alt-name-input funpairdl-section-name-input" data-section="${id}"
              placeholder="群組名稱(留空則用帖子標題)" value="${titleHtml}">`
    : `<span class="funpairdl-section-name">${titleHtml}</span>`;
  const sub = subLabelHtml ? `<span class="funpairdl-section-sub">${subLabelHtml}</span>` : "";
  const remove = o.removable
    ? `<button class="funpairdl-group-remove funpairdl-section-remove" data-section="${id}"
               title="移除此群組,裡面的列送回原段落" type="button">✕</button>`
    : "";
  return `<div class="funpairdl-section-group" data-section="${id}">
      <div class="funpairdl-section-header">
        <input type="checkbox" class="funpairdl-section-cb" data-section="${id}" ${checked ? "checked" : ""}>
        <span class="funpairdl-section-toggle" data-section="${id}">${o.open ? "▾" : "▸"}</span>
        ${nameCell}${sub}
        <span class="funpairdl-section-count">${countText}</span>${remove}
      </div>
      <div class="funpairdl-section-body" style="display:${o.open ? "block" : "none"}">${bodyHtml}</div>
    </div>`;
}

// Folder/pair name for a section id: OP sections use their heading, comment
// groups the work name their heading gave them, user groups what was typed.
// Empty or generic ("Video link", "Downloads") → the topic title.
function _collectionPairName(parsed, id) {
  let name = "";
  if (/^\d+$/.test(id)) name = (parsed.sections[parseInt(id)] || {}).name || "";
  else if (id.startsWith("c")) name = ((parsed.commentGroups || []).find((g) => g.id === id) || {}).name || "";
  else if (id.startsWith("x")) name = ((parsed.extraSections || []).find((g) => g.id === id) || {}).name || "";
  name = name.trim();
  return (!name || _isGenericSectionName(name)) ? parsed.title : name;
}

// Add an empty, user-named section (id "x1", "x2", …). Idempotent per id so
// the batch card can replay saved groups.
function _addCollectionSection(panel, parsed, name, id, focus) {
  if (!parsed.extraSections) parsed.extraSections = [];
  if (id) {
    const existing = panel.querySelector(`.funpairdl-section-group[data-section="${id}"]`);
    if (existing) return existing;
  } else {
    let n = 1;
    while (parsed.extraSections.some((x) => x.id === `x${n}`) ||
           panel.querySelector(`.funpairdl-section-group[data-section="x${n}"]`)) n++;
    id = `x${n}`;
  }
  parsed.extraSections.push({ id, name: name || "" });
  const tmp = document.createElement("div");
  tmp.innerHTML = _collectionGroupHTML(id, escapeAttr(name || ""), "", "empty", "", true,
    { editable: true, removable: true, open: true });
  const group = tmp.firstElementChild;
  const groups = panel.querySelectorAll(".funpairdl-section-group");
  const last = groups[groups.length - 1];
  const parent = last ? last.parentNode : panel.querySelector(".funpairdl-panel-body");
  // Sit after the OP sections / earlier user groups, before comment groups.
  const anchor = parent.querySelector('.funpairdl-section-group[data-section^="c"]')
    || parent.querySelector(":scope > .funpairdl-extras");
  if (anchor) parent.insertBefore(group, anchor); else parent.appendChild(group);
  _wireCollectionGroup(panel, parsed, group);
  updateSendButton(panel, parsed);
  if (focus) {
    const inp = group.querySelector(".funpairdl-section-name-input");
    if (inp) inp.focus();
  }
  return group;
}

// Undo every drag move and drop every user group — the panel returns to
// what parsing produced. Also the escape hatch for a saved arrangement the
// batch card replays.
function _resetCollectionLayout(panel, parsed) {
  panel.querySelectorAll(".funpairdl-item[data-key]").forEach((row) => {
    if (row.dataset.home) _moveItemToSection(panel, parsed, row, row.dataset.home);
  });
  for (const x of [...(parsed.extraSections || [])]) {
    const group = panel.querySelector(`.funpairdl-section-group[data-section="${x.id}"]`);
    if (group) group.remove();
  }
  parsed.extraSections = [];
  parsed.sectionOverride = {};
  _refreshSectionCounts(panel);
  updateSendButton(panel, parsed);
  panel.dispatchEvent(new Event("change", { bubbles: true }));
}

// Remove a user section; its rows go back to the section they were parsed in.
function _removeCollectionSection(panel, parsed, id) {
  const group = panel.querySelector(`.funpairdl-section-group[data-section="${id}"]`);
  if (!group) return;
  group.querySelectorAll(".funpairdl-item[data-key]").forEach((row) => {
    _moveItemToSection(panel, parsed, row, row.dataset.home || "0");
  });
  group.remove();
  parsed.extraSections = (parsed.extraSections || []).filter((x) => x.id !== id);
  _refreshSectionCounts(panel);
  updateSendButton(panel, parsed);
  panel.dispatchEvent(new Event("change", { bubbles: true }));
}

// ─── Panel extras: a pasted link, the links nothing downloads ───

// A mirror found elsewhere (Discord, another topic, a reply the parser
// missed) is pasted into the post's panel and rides along with its files:
// it is probed, planned and sent like a parsed row. The post's paid /
// store links are listed below it.
function _panelExtrasHTML(parsed) {
  const others = parsed.otherLinks || [];
  const list = others.map((o) => {
    const text = o.label || o.url;
    const note = o.note ? ` <span class="funpairdl-note">${escapeAttr(o.note)}</span>` : "";
    return `<li><a href="${escapeAttr(o.url)}" target="_blank" rel="noopener noreferrer">${escapeAttr(text)}</a>
      <span class="funpairdl-tag-source">${escapeAttr(o.host)}</span>${note}</li>`;
  }).join("");
  const othersBlock = others.length ? `
    <details class="funpairdl-other-links">
      <summary>其他連結（不會下載，記進 funlib.json）${others.length}</summary>
      <ul>${list}</ul>
    </details>` : "";
  return `<div class="funpairdl-extras">
    <div class="funpairdl-paste-row">
      <input type="text" class="funpairdl-paste-url" placeholder="貼上在別處找到的連結（鏡像、補檔）">
      <select class="funpairdl-paste-target" title="加到哪一組"></select>
      <button type="button" class="funpairdl-add-alt-btn funpairdl-paste-add">加入</button>
    </div>
    <div class="funpairdl-paste-msg" hidden></div>
    ${othersBlock}
  </div>`;
}

// Targets for the paste box: the single panel's groups, or the collection
// panel's sections (OP sections, comment groups, user groups).
function _pasteTargets(panel, parsed) {
  if (parsed.mode === "single") {
    return (parsed.groupState ? parsed.groupState.groups : ["Main"]).map((g) => ({ id: g, name: g }));
  }
  return [...panel.querySelectorAll(".funpairdl-section-group[data-section]")].map((g) => {
    const nameEl = g.querySelector(".funpairdl-section-name, .funpairdl-section-name-input");
    const name = nameEl ? (nameEl.value || nameEl.textContent || "").trim() : "";
    return { id: g.dataset.section, name: name || _collectionPairName(parsed, g.dataset.section) };
  });
}

function _refreshPasteTargets(panel, parsed) {
  const sel = panel.querySelector(".funpairdl-paste-target");
  if (!sel) return;
  const keep = sel.value;
  sel.innerHTML = _pasteTargets(panel, parsed)
    .map((t) => `<option value="${escapeAttr(t.id)}">${escapeAttr(t.name)}</option>`).join("");
  if ([...sel.options].some((o) => o.value === keep)) sel.value = keep;
}

// Pure: the row a pasted URL becomes — a script for a .funscript or an
// AIRscripts share, else a video (a file-locker link holding a funscript is
// re-routed by its probed name at send time, as parsed rows are). null for
// anything that is no http(s) URL.
function _pastedRow(url) {
  const u = String(url || "").trim();
  if (!/^https?:\/\/\S+$/i.test(u)) return null;
  try { new URL(u); } catch (e) { return null; }
  const air = _airscriptsShareId(u);
  if (air || /\.funscript(?:[?#]|$)/i.test(u)) {
    const fn = air ? `airscripts ${air}.funscript`
      : decodeURIComponent(u.split(/[?#]/)[0].split("/").pop() || "") || "pasted.funscript";
    const axis = detectAxis(fn);
    return { kind: "script", item: {
      url: u, source: "comment", filename: fn, axis, isMultiAxis: axis !== "main",
      author: "", note: "手動加入", pasted: true,
    } };
  }
  return { kind: "video", item: {
    url: u, priority: getVideoPriority(u, true), source: "comment", label: getVideoLabel(u),
    isBundle: isBundleUrl(u), note: "手動加入", pasted: true,
  } };
}

function _pasteMessage(panel, text) {
  const msg = panel.querySelector(".funpairdl-paste-msg");
  if (!msg) return;
  msg.hidden = !text;
  msg.textContent = text || "";
}

// Add a pasted URL to `target` (a group name / section id). Returns the
// row's key, or "" when nothing was added.
function _addPastedLink(panel, parsed, url, target) {
  const row = _pastedRow(url);
  if (!row) { _pasteMessage(panel, "這不是一個網址"); return ""; }
  const { kind, item } = row;
  const known = parsed.mode === "single"
    ? [...parsed.videos, ...parsed.scripts]
    : [...parsed.sections.flatMap((s) => [...s.videos, ...s.scripts]),
       ...(parsed.commentVideos || []), ...(parsed.commentScripts || [])];
  if (known.some((x) => x.url === item.url)) { _pasteMessage(panel, "這個連結已經在清單裡"); return ""; }

  let key = "";
  let node = null;
  if (parsed.mode === "single") {
    const group = parsed.groupState.groups.includes(target) ? target : "Main";
    const list = kind === "script" ? parsed.scripts : parsed.videos;
    const idx = list.length;
    item.autoGroup = group;
    list.push(item);
    const prefix = kind === "script" ? "script" : "video";
    key = `${prefix}-${idx}`;
    parsed.groupState.itemGroup[key] = group;
    const tmp = document.createElement("div");
    tmp.innerHTML = (kind === "script"
      ? renderScriptItem(item, idx, prefix, true, true)
      : renderVideoItem(item, idx, prefix, true, true)).trim();
    node = tmp.firstElementChild;
    const select = document.createElement("select");
    select.className = "funpairdl-item-group-select";
    select.innerHTML = _groupOptionsHTML(group, parsed.groupState.groups);
    node.appendChild(select);
    const body = panel.querySelector(`.funpairdl-group-body[data-group="${group}"]`);
    if (!body) return "";
    body.appendChild(node);
    _wireItemGroupSelect(panel, parsed, select);
    _updateInheritancePreviews(panel, parsed);
  } else {
    const groupEl = panel.querySelector(`.funpairdl-section-group[data-section="${target}"]`)
      || panel.querySelector(".funpairdl-section-group[data-section]");
    if (!groupEl) return "";
    const list = kind === "script" ? (parsed.commentScripts = parsed.commentScripts || [])
      : (parsed.commentVideos = parsed.commentVideos || []);
    const idx = list.length;
    list.push(item);
    const prefix = kind === "script" ? "cs" : "cv";
    key = `${prefix}-${idx}`;
    const tmp = document.createElement("div");
    tmp.innerHTML = (kind === "script"
      ? renderScriptItem(item, idx, prefix, true, true)
      : renderVideoItem(item, idx, prefix, true, true)).trim();
    node = tmp.firstElementChild;
    node.dataset.home = groupEl.dataset.section;
    const body = groupEl.querySelector(".funpairdl-section-body");
    body.appendChild(node);
    body.style.display = "block";
    const toggle = groupEl.querySelector(".funpairdl-section-toggle");
    if (toggle) toggle.textContent = "▾";
    const scb = groupEl.querySelector(".funpairdl-section-cb");
    if (scb && !scb.checked) scb.checked = true;
    _refreshSectionCounts(panel);
    updateSendButton(panel, parsed);
  }
  node.dataset.touched = "1";   // the user asked for it: no plan unticks it
  if (kind === "script" && panel._probeScript) panel._probeScript(item, key);
  if (kind === "video" && panel._probeVideo) panel._probeVideo(item, key);
  panel._pasted = panel._pasted || [];
  panel._pasted.push({ url: item.url, target });
  _pasteMessage(panel, "");
  panel.dispatchEvent(new Event("change", { bubbles: true }));
  if (parsed.mode === "single") _scheduleWorkPlan(panel, parsed);
  _scheduleVideoPlan(panel, parsed);
  return key;
}

function _wirePanelExtras(panel, parsed) {
  const box = panel.querySelector(".funpairdl-extras");
  if (!box) return;
  const input = box.querySelector(".funpairdl-paste-url");
  const sel = box.querySelector(".funpairdl-paste-target");
  const add = box.querySelector(".funpairdl-paste-add");
  _refreshPasteTargets(panel, parsed);
  // Groups come and go (new Alt, user sections): list them when opened.
  sel.addEventListener("focus", () => _refreshPasteTargets(panel, parsed));
  sel.addEventListener("mousedown", () => _refreshPasteTargets(panel, parsed));
  const go = () => {
    if (_addPastedLink(panel, parsed, input.value, sel.value)) input.value = "";
  };
  add.addEventListener("click", go);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); go(); }
  });
  // Typing in the box is no change to the post's selection.
  for (const el of [input, sel]) el.addEventListener("change", (e) => e.stopPropagation());
}

// ─── Create panel element ───

function createPanel(parsed) {
  const panel = document.createElement("div");
  panel.id = "funpairdl-panel";
  panel.dataset.mode = parsed.mode;

  let html = `
    <div class="funpairdl-panel-header">
      <span class="funpairdl-icon">⬇</span>
      <span>FunPairDL</span>
      ${parsed.mode === "collection" ? '<span class="funpairdl-tag-bundle" style="margin-left:6px">Collection</span>' : ""}
      <button class="funpairdl-panel-close" id="funpairdl-close">✕</button>
    </div>
    <div class="funpairdl-panel-body">`;

  if (parsed.mode === "collection") {
    html += buildCollectionPanelHTML(parsed);
  } else {
    html += buildSinglePanelHTML(parsed);
  }

  html += `</div>
    <div class="funpairdl-panel-footer">
      <div class="funpairdl-resolution-row">
        <label class="funpairdl-resolution-label">Resolution</label>
        <select id="funpairdl-resolution" class="funpairdl-resolution-select">
          <option value="best">Best</option>
          <option value="2160">2160p (4K)</option>
          <option value="1080">1080p</option>
          <option value="720">720p</option>
          <option value="480">480p</option>
          <option value="360">360p</option>
        </select>
      </div>
      <div class="funpairdl-resolution-row">
        <label class="funpairdl-item" style="margin:0;padding:2px 0">
          <input type="checkbox" id="funpairdl-auto-rename" checked>
          <span class="funpairdl-label">Auto Rename</span>
        </label>
      </div>
      <button id="funpairdl-send" class="funpairdl-send-btn">Send to FunPairDL</button>
    </div>`;

  panel.innerHTML = html;
  return panel;
}

// ─── Probing logic ───

function setupProbing(panel, parsed) {
  const probeResults = {};
  _watchUserTouches(panel);

  function updateVideoSize(probeKey, info) {
    const sizeEl = panel.querySelector(`[data-probe="${probeKey}"]`);
    if (!sizeEl || !info) return;

    if (info.formats && info.formats.length > 0) {
      const withHeight = info.formats.filter(f => f.height > 0);
      const resSelect = document.getElementById("funpairdl-resolution");
      const pref = resSelect ? resSelect.value : "best";
      let targetFmt = null;
      if (pref !== "best" && withHeight.length > 0) {
        const target = parseInt(pref);
        targetFmt = withHeight.find(f => f.height === target);
        if (!targetFmt) targetFmt = info.formats[info.formats.length - 1];
      } else {
        targetFmt = info.formats[info.formats.length - 1];
      }
      const fmtSize = targetFmt && targetFmt.size ? formatSize(targetFmt.size) : "";
      if (withHeight.length > 0) {
        const lo = withHeight[0].height;
        const hi = withHeight[withHeight.length - 1].height;
        const resRange = lo === hi ? `${hi}p` : `${lo}p~${hi}p`;
        sizeEl.textContent = [resRange, fmtSize].filter(Boolean).join(" ");
      } else {
        sizeEl.textContent = fmtSize;
      }
    } else if (info.size) {
      sizeEl.textContent = formatSize(info.size);
    } else {
      sizeEl.textContent = "";
    }
    // Duration next to the size — the number a user can check a script
    // against by eye.
    const dur = formatDuration(info.duration);
    if (dur) sizeEl.textContent = [sizeEl.textContent, dur].filter(Boolean).join(" · ");
    // Filename + bundle are handled by showProbeExtras()
  }

  // Shared: create bundle dropdown + update filename label
  function showProbeExtras(sizeEl, probeKey, info) {
    // Filename display
    if (info.filename) {
      const item = sizeEl.closest(".funpairdl-item");
      if (item) {
        const labelEl = item.querySelector(".funpairdl-label");
        if (labelEl) {
          const current = labelEl.textContent.trim();
          if (!current.includes(".") || current.length < 6 || current.startsWith("[External]")) {
            labelEl.textContent = info.filename;
          }
          item.title = info.filename;
        }
      }
    }

    // Bundle dropdown (Pixeldrain lists, MEGA folders, GoFile folders)
    if (info.files && info.files.length > 0) {
      const item = sizeEl.closest(".funpairdl-item");
      // Two folders listing the same files (name + size) are one pack on
      // two hosts: only the first is downloaded, the other is its fallback.
      if (item) {
        const sig = info.files.map((f) => `${(f.name || "").toLowerCase()}|${f.size || 0}`).sort().join("\n");
        panel._bundleSigs = panel._bundleSigs || {};
        const twin = Object.entries(panel._bundleSigs).find(([k, v]) => v === sig && k !== probeKey);
        panel._bundleSigs[probeKey] = sig;
        if (twin) {
          const cb = item.querySelector('input[type="checkbox"][name]');
          if (cb && !item.dataset.touched) _setChecked(panel, cb, false);
          _setRowTag(item, "alternate", "備援（同內容合集）", "和另一個合集列出一樣的檔案；首選失敗時再用");
        }
      }
      if (item && !item.nextElementSibling?.classList?.contains("funpairdl-bundle-files")) {
        const dropdown = document.createElement("div");
        dropdown.className = "funpairdl-bundle-files";
        dropdown.style.display = "none";
        dropdown.innerHTML = info.files.map((f) => _bundleFileRowHTML(f, probeKey)).join("");
        item.after(dropdown);
        // Several works in one bundle: show how they will be split into
        // pairs, as sub-groups the user can rearrange before sending. A
        // pack in a single post's Main is planned with the post's other
        // rows instead (the work plan below Main) — one plan, one set of
        // labels.
        if (!(parsed.mode === "single" && item.closest('.funpairdl-group-body[data-group="Main"]'))) {
          _planBundleLayout(panel, parsed, dropdown, info.files, probeKey);
        }

        let bundleTag = item.querySelector(".funpairdl-tag-bundle");
        if (!bundleTag) {
          bundleTag = document.createElement("span");
          bundleTag.className = "funpairdl-tag-bundle";
          const sizeSpan = item.querySelector(".funpairdl-size");
          if (sizeSpan) sizeSpan.before(bundleTag);
        }
        bundleTag.textContent = `${info.files.length} files ▾`;
        bundleTag.style.cursor = "pointer";
        bundleTag.addEventListener("click", (e) => {
          e.preventDefault(); e.stopPropagation();
          const visible = dropdown.style.display !== "none";
          dropdown.style.display = visible ? "none" : "block";
          bundleTag.textContent = visible ? `${info.files.length} files ▾` : `${info.files.length} files ▴`;
        });
      }
    }
  }

  // A failed probe is often transient (a Cloudflare challenge, a dropped
  // connection, a host that answers on the second try). Failures are never
  // cached, so one delayed re-probe recovers those instead of leaving "?"
  // until the panel is reopened.
  const _retried = new Set();
  function _retryLater(probeKey, fn) {
    if (_retried.has(probeKey)) return false;
    _retried.add(probeKey);
    setTimeout(fn, PROBE_RETRY_DELAY_MS);
    return true;
  }

  function probeVideo(v, probeKey) {
    const sizeEl = panel.querySelector(`[data-probe="${probeKey}"]`);
    if (!sizeEl) return;
    sizeEl.textContent = "...";
    _probeBegin(panel, probeKey);
    probeUrl(v.url).then((info) => {
      if (!info) {
        sizeEl.textContent = "?";
        v.probeFailed = true;
        v.probeError = _probeErrors.get(v.url) || "";
        if (v.probeError) sizeEl.title = v.probeError;
        _retryLater(probeKey, () => probeVideo(v, probeKey));
        _probeEnd(panel, parsed, probeKey);
        // The plan hears about the failure too: a dead link never wins.
        _scheduleVideoPlan(panel, parsed);
        return;
      }
      v.probeFailed = false;
      v.probeError = "";
      // A folder/list link: its files are planned in their own dropdown.
      v.probedIsBundle = Array.isArray(info.files) && info.files.length > 0;
      probeResults[probeKey] = info;
      // A file-locker URL (pixeldrain /u/, mega /file/, ...) carries no type
      // hint, so a funscript hosted there is initially treated as a "video".
      // Remember the probed filename so send-time can re-route it to scripts.
      if (info.filename) v.probedFilename = info.filename;
      if (Array.isArray(info.tags) && info.tags.length) v.probedTags = info.tags;
      if (info.thumbnail) v.probedThumb = info.thumbnail;
      if (info.duration) v.probedDuration = Number(info.duration) || 0;
      // What the video plan compares: bytes and the best height on offer.
      v.probedSize = Number(info.size) || 0;
      v.probedHeight = Math.max(0, Number(info.height) || 0, ...((info.formats || []).map((f) => Number(f.height) || 0)));
      // The frame's width too: 2:1 is a VR render of what 16:9 shows in 2D.
      // Scaled to the height kept above — a header read from the smallest
      // format (202x360) is the shape of the 1080p one (606x1080).
      const fw = Number(info.width) || 0, fh = Number(info.height) || 0;
      v.probedWidth = fw && fh && v.probedHeight ? Math.round(fw * v.probedHeight / fh) : fw;
      v.probedFormats = (info.formats || []).map((f) => ({ height: Number(f.height) || 0, size: Number(f.size) || 0 }));
      updateVideoSize(probeKey, info);
      showProbeExtras(sizeEl, probeKey, info);
      _attachMediaHints(sizeEl.closest(".funpairdl-item"), info);
      _scheduleWorkPlan(panel, parsed);
      _scheduleVideoPlan(panel, parsed);
      _probeEnd(panel, parsed, probeKey);
    });
  }

  function probeScript(s, probeKey) {
    const sizeEl = panel.querySelector(`[data-probe="${probeKey}"]`);
    if (!sizeEl) return;
    sizeEl.textContent = "...";
    _probeBegin(panel, probeKey);
    const handleResult = (info) => {
      if (!info) {
        sizeEl.textContent = "?";
        _retryLater(probeKey, () => probeScript(s, probeKey));
        _probeEnd(panel, parsed, probeKey);
        return;
      }
      probeResults[probeKey] = info;
      sizeEl.textContent = [info.size ? formatSize(info.size) : "", formatDuration(info.duration)]
        .filter(Boolean).join(" · ");
      if (info.duration) s.probedDuration = Number(info.duration) || 0;
      if (info.video_url) s.probedLink = info.video_url;
      s.probedSize = Number(info.size) || 0;
      showProbeExtras(sizeEl, probeKey, info);
      _scheduleWorkPlan(panel, parsed);
      _probeEnd(panel, parsed, probeKey);
    };
    if (s.url.includes("discuss.eroscripts.com/uploads/short-url/")) {
      resolveShortUrl(s.url).then((resolved) => {
        if (resolved === s.url) { sizeEl.textContent = "?"; _probeEnd(panel, parsed, probeKey); return; }
        // The CDN path's basename is the upload's sha1 — the library lookup
        // tells an identical script by it.
        s.resolvedUrl = resolved;
        probeUrl(resolved).then(handleResult);
      });
    } else {
      probeUrl(s.url).then(handleResult);
    }
  }

  // A row added later (a pasted link) is probed the same way.
  panel._probeVideo = probeVideo;
  panel._probeScript = probeScript;

  // Probe based on mode
  if (parsed.mode === "collection") {
    parsed.sections.forEach((section, si) => {
      section.videos.forEach((v, vi) => probeVideo(v, `sv-${si}-${vi}`));
      section.scripts.forEach((s, si2) => probeScript(s, `ss-${si}-${si2}`));
    });
    if (parsed.commentVideos) parsed.commentVideos.forEach((v, i) => probeVideo(v, `cv-${i}`));
    if (parsed.commentScripts) parsed.commentScripts.forEach((s, i) => probeScript(s, `cs-${i}`));
  } else {
    parsed.videos.forEach((v, i) => probeVideo(v, `video-${i}`));
    parsed.scripts.forEach((s, i) => probeScript(s, `script-${i}`));
  }

  // The decisions (which video to download, is the work in the library)
  // need the probes' names, sizes and durations: they run once every probe
  // has answered, or after 20 s regardless.
  if (panel._probeSettleTimer) clearTimeout(panel._probeSettleTimer);
  panel._probeSettleTimer = setTimeout(() => _onProbesSettled(panel, parsed), PROBE_SETTLE_TIMEOUT_MS);
  // A batch of topics shares 4 probe slots, so a card's probes can wait
  // minutes; past this they stop holding its decisions back.
  panel._probeDeadline = Date.now() + PROBE_HARD_DEADLINE_MS;
  if (panel._probeDeadlineTimer) clearTimeout(panel._probeDeadlineTimer);
  panel._probeDeadlineTimer = setTimeout(() => _onProbesSettled(panel, parsed), PROBE_HARD_DEADLINE_MS + 100);
  if (!panel._probePending || panel._probePending.size === 0) _onProbesSettled(panel, parsed);

  // Resolution change → update all video sizes
  const resSelect = document.getElementById("funpairdl-resolution");

  // Load saved resolution preference, falling back to server default_resolution
  function _applyResolution(val) {
    if (val && resSelect) {
      resSelect.value = val;
      for (const [key, info] of Object.entries(probeResults)) updateVideoSize(key, info);
    }
  }

  // Fetch server config for default_resolution (used when no browser preference)
  const configPromise = _sendMsg("get-config", {}).catch(() => ({}));

  if (window.funpairdlBridge) {
    window.funpairdlBridge.storage.get("preferredResolution").then((val) => {
      if (val) { _applyResolution(val); }
      else { configPromise.then((cfg) => _applyResolution(cfg.default_resolution)); }
    });
  } else if (typeof chrome !== "undefined" && chrome.storage) {
    chrome.storage.local.get("preferredResolution", (result) => {
      if (result.preferredResolution) { _applyResolution(result.preferredResolution); }
      else { configPromise.then((cfg) => _applyResolution(cfg.default_resolution)); }
    });
  } else {
    // No storage available — use server config
    configPromise.then((cfg) => _applyResolution(cfg.default_resolution));
  }

  resSelect.addEventListener("change", () => {
    if (window.funpairdlBridge) {
      window.funpairdlBridge.storage.set({ preferredResolution: resSelect.value });
    } else if (typeof chrome !== "undefined" && chrome.storage) {
      chrome.storage.local.set({ preferredResolution: resSelect.value });
    }
    for (const [key, info] of Object.entries(probeResults)) updateVideoSize(key, info);
    // The resolution is the floor the video pick honours.
    _scheduleVideoPlan(panel, parsed);
  });
}

// ─── Collection mode: section toggle/select logic ───

// Wire one section block: expand/collapse, section checkbox ⇄ its rows,
// name editing and removal for user groups. Called for every block at panel
// setup and again for each group added later.
function _wireCollectionGroup(panel, parsed, group) {
  const id = group.dataset.section;
  const toggle = group.querySelector(".funpairdl-section-toggle");
  const body = group.querySelector(".funpairdl-section-body");
  const header = group.querySelector(".funpairdl-section-header");
  const cb = group.querySelector(".funpairdl-section-cb");

  if (toggle && body) {
    toggle.addEventListener("click", () => {
      const visible = body.style.display !== "none";
      body.style.display = visible ? "none" : "block";
      toggle.textContent = visible ? "▸" : "▾";
    });
  }
  if (header) {
    header.style.cursor = "pointer";
    header.addEventListener("click", (e) => {
      if (e.target.tagName === "INPUT" || e.target.tagName === "BUTTON") return;
      if (toggle) toggle.click();
    });
  }
  if (cb && body) {
    // Section checkbox → check/uncheck every row in it
    cb.addEventListener("change", () => {
      body.querySelectorAll('input[type="checkbox"]').forEach((inner) => {
        inner.checked = cb.checked;
      });
      updateSendButton(panel, parsed);
    });
    // Row checkbox → bubble up to the section checkbox
    body.addEventListener("change", (e) => {
      if (e.target.type !== "checkbox") return;
      cb.checked = body.querySelector('input[type="checkbox"]:checked') !== null;
      updateSendButton(panel, parsed);
    });
  }
  const nameInp = group.querySelector(".funpairdl-section-name-input");
  if (nameInp) {
    nameInp.addEventListener("input", () => {
      const ex = (parsed.extraSections || []).find((x) => x.id === id);
      if (ex) ex.name = nameInp.value;
    });
  }
  const rm = group.querySelector(".funpairdl-section-remove");
  if (rm) {
    rm.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      _removeCollectionSection(panel, parsed, id);
    });
  }
}

function setupCollectionEvents(panel, parsed) {
  panel.querySelectorAll(".funpairdl-section-group")
    .forEach((group) => _wireCollectionGroup(panel, parsed, group));

  const addBtn = panel.querySelector("#funpairdl-add-section");
  if (addBtn) {
    addBtn.addEventListener("click", () => {
      _addCollectionSection(panel, parsed, "", null, true);
      panel.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  const resetBtn = panel.querySelector("#funpairdl-reset-layout");
  if (resetBtn) resetBtn.addEventListener("click", () => _resetCollectionLayout(panel, parsed));

  // Select All checkbox
  const selectAll = panel.querySelector("#funpairdl-select-all");
  if (selectAll) {
    selectAll.addEventListener("change", () => {
      panel.querySelectorAll(".funpairdl-section-cb").forEach((cb) => {
        cb.checked = selectAll.checked;
        cb.dispatchEvent(new Event("change"));
      });
    });
  }

  updateSendButton(panel, parsed);
}

function updateSendButton(panel, parsed) {
  const sendBtn = panel.querySelector("#funpairdl-send");
  if (!sendBtn || parsed.mode !== "collection") return;
  const checkedCount = panel.querySelectorAll(".funpairdl-section-cb:checked").length;
  sendBtn.textContent = `Send ${checkedCount} pair${checkedCount !== 1 ? "s" : ""} to FunPairDL`;
}

// ─── Send logic ───

// Returns {sent, failed, error?} — pairs enqueued / pairs that errored — so
// the headless auto-send path can report an outcome. The interactive click
// handler ignores the return value; all UI feedback still happens on sendBtn.
async function handleSend(panel, parsed) {
  const sendBtn = panel.querySelector("#funpairdl-send");
  sendBtn.disabled = true;
  sendBtn.textContent = "Checking server...";

  const serverOk = await checkServer();
  if (!serverOk) {
    sendBtn.textContent = "Server offline!";
    sendBtn.classList.add("funpairdl-error");
    setTimeout(() => {
      sendBtn.textContent = parsed.mode === "collection" ? "Send to FunPairDL" : "Send to FunPairDL";
      sendBtn.classList.remove("funpairdl-error");
      sendBtn.disabled = false;
      if (parsed.mode === "collection") updateSendButton(panel, parsed);
    }, 3000);
    return { sent: 0, failed: 0, error: "server_offline" };
  }

  const resSelect = document.getElementById("funpairdl-resolution");
  const preferredResolution = resSelect ? resSelect.value : "best";
  const autoRenameCb = document.getElementById("funpairdl-auto-rename");
  const autoRename = autoRenameCb ? autoRenameCb.checked : true;

  if (parsed.mode === "collection") {
    return await handleCollectionSend(panel, parsed, sendBtn, preferredResolution, autoRename);
  }
  return await handleSingleSend(panel, parsed, sendBtn, preferredResolution, autoRename);
}

async function handleSingleSend(panel, parsed, sendBtn, preferredResolution, autoRename) {
  sendBtn.textContent = "Resolving URLs...";

  // Bucket selected URLs by group, then resolve per-bucket. Within each
  // bucket we still resolve everything in parallel — the only reason we
  // bucket first is to keep the group association after resolution.
  const buckets = {}; // groupName → { videoUrls, scriptUrls, scriptAuthorMap }
  function _bucket(g) {
    if (!buckets[g]) buckets[g] = { videoUrls: [], scriptUrls: [], scriptAuthorMap: {}, filenames: {}, bundlePlan: {}, alternates: {}, durations: {}, setLabels: {} };
    return buckets[g];
  }
  const bundlePlan = panel._bundlePlan || {};

  panel.querySelectorAll('input[name="video"]:checked').forEach((cb) => {
    const idx = parseInt(cb.value);
    const video = parsed.videos[idx];
    const key = `video-${idx}`;
    const gname = (parsed.groupState && parsed.groupState.itemGroup[key]) || "Main";
    const b = _bucket(gname);
    // Work group the row was placed in by the pairing preview (plain rows).
    if (bundlePlan[video.url]) b.bundlePlan[video.url] = bundlePlan[video.url];
    // Mirrors / re-encodes the video plan set aside: tried only on failure.
    if (panel._alternates && panel._alternates[video.url]) b.alternates[video.url] = [...panel._alternates[video.url]];
    const bundleCbs = panel.querySelectorAll(`.funpairdl-bundle-cb[data-probe-key="${key}"]`);
    if (bundleCbs.length > 0) {
      bundleCbs.forEach((bcb) => {
        if (bcb.checked) {
          const realName = bcb.dataset.fileName || "";
          const fn = realName.toLowerCase();
          // Carry the real filename — bundle file URLs are random ids, so
          // without this the backend can't name pairs or match scripts.
          if (realName) b.filenames[bcb.dataset.fileUrl] = realName;
          if (fn.endsWith(".funscript")) b.scriptUrls.push(bcb.dataset.fileUrl);
          else {
            b.videoUrls.push(bcb.dataset.fileUrl);
            // A pack file's length is its streaming copy's (the plan knows which).
            const d = _planDuration(panel, parsed, bcb.dataset.fileUrl, Number(bcb.dataset.duration) || 0);
            if (d) b.durations[bcb.dataset.fileUrl] = d;
          }
          // The pack's video won the video plan: the other links are its fallbacks.
          const alts = panel._alternates && panel._alternates[bcb.dataset.fileUrl];
          if (alts && alts.length) b.alternates[bcb.dataset.fileUrl] = [...alts];
          // The sub-group this file was placed in (see _renderBundleGroups).
          if (bundlePlan[bcb.dataset.fileUrl]) b.bundlePlan[bcb.dataset.fileUrl] = bundlePlan[bcb.dataset.fileUrl];
        }
      });
    } else {
      // Probe may have revealed the real filename for a file-locker link
      // (pixeldrain /u/, mega /file/, gofile) whose URL is a random id. Carry
      // it in the filenames map keyed by the SAME URL we push so the backend
      // names the item — and so its off-slot prober (which only fires on items
      // with total_bytes==0) still runs even when we seed a probed size.
      if (video.probedFilename) b.filenames[video.url] = video.probedFilename;
      if ((video.probedFilename || "").toLowerCase().endsWith(".funscript")) {
        // Probe revealed this "video" link is actually a funscript (common when
        // the script is hosted on pixeldrain/mega rather than as a .funscript
        // upload). Route it to scripts so it pairs with the real video instead
        // of landing in a separate group as an orphaned "video".
        b.scriptUrls.push(video.url);
      } else {
        b.videoUrls.push(video.url);
        const d = _planDuration(panel, parsed, video.url, video.probedDuration || 0);
        if (d) b.durations[video.url] = d;
      }
    }
  });

  panel.querySelectorAll('input[name="script"]:checked').forEach((cb) => {
    const idx = parseInt(cb.value);
    const script = parsed.scripts[idx];
    const key = `script-${idx}`;
    const gname = (parsed.groupState && parsed.groupState.itemGroup[key]) || "Main";
    const b = _bucket(gname);
    b.scriptUrls.push(script.url);
    if (script.probedDuration) b.durations[script.url] = Number(script.probedDuration);
    if (script.author) b.scriptAuthorMap[script.url] = script.author;
    // Carry the script's real name (the attachment's link text). A forum
    // short-url resolves to a CDN path whose basename is a content hash, so
    // without this the backend files the item as "0a1b2c3d….funscript" until
    // download time — and the bundle split, which runs before that, can't
    // match "Work A_regular.funscript" to video "Work A" by name and falls
    // back to guessing by document order. External-host rows carry a
    // "[External] …" placeholder, not a filename; the probe names those.
    if (script.filename && !script.isExternal) b.filenames[script.url] = script.filename;
    if (script.setLabel) b.setLabels[script.url] = script.setLabel;
    if (bundlePlan[script.url]) b.bundlePlan[script.url] = bundlePlan[script.url];
  });

  // Build groups list in the user-visible order; drop empties.
  const groupOrder = (parsed.groupState && parsed.groupState.groups) || ["Main"];
  const groups = [];
  for (const gname of groupOrder) {
    const b = buckets[gname];
    if (!b || (b.videoUrls.length === 0 && b.scriptUrls.length === 0)) continue;
    const [resolvedV, resolvedS] = await Promise.all([
      resolveAllUrls(b.videoUrls), resolveAllUrls(b.scriptUrls),
    ]);
    const resolvedAuthors = {};
    for (let i = 0; i < b.scriptUrls.length; i++) {
      const author = b.scriptAuthorMap[b.scriptUrls[i]];
      if (author) resolvedAuthors[resolvedS[i]] = author;
    }
    // Re-key the real filenames onto the resolved URLs (the backend stores
    // items by their resolved URL).
    const resolvedFilenames = {};
    resolvedV.forEach((u, i) => { if (b.filenames[b.videoUrls[i]]) resolvedFilenames[u] = b.filenames[b.videoUrls[i]]; });
    resolvedS.forEach((u, i) => { if (b.filenames[b.scriptUrls[i]]) resolvedFilenames[u] = b.filenames[b.scriptUrls[i]]; });
    const resolvedSetLabels = {};
    resolvedS.forEach((u, i) => { if (b.setLabels[b.scriptUrls[i]]) resolvedSetLabels[u] = b.setLabels[b.scriptUrls[i]]; });
    // Probed byte sizes keyed by resolved URL — the backend seeds each
    // item's total_bytes from these so Size shows immediately in the queue.
    const resolvedSizes = {};
    resolvedV.forEach((u, i) => { const sz = _probedSizeFor(b.videoUrls[i], u); if (sz > 0) resolvedSizes[u] = sz; });
    resolvedS.forEach((u, i) => { const sz = _probedSizeFor(b.scriptUrls[i], u); if (sz > 0) resolvedSizes[u] = sz; });
    // Work-group labels keyed by the resolved URL (a forum short-url
    // resolves to the CDN URL the backend stores).
    const resolvedPlan = {};
    resolvedV.forEach((u, i) => { const lb = b.bundlePlan[b.videoUrls[i]]; if (lb) resolvedPlan[u] = lb; });
    resolvedS.forEach((u, i) => { const lb = b.bundlePlan[b.scriptUrls[i]]; if (lb) resolvedPlan[u] = lb; });
    const resolvedAlternates = {};
    resolvedV.forEach((u, i) => { const alts = b.alternates[b.videoUrls[i]]; if (alts && alts.length) resolvedAlternates[u] = alts; });
    const resolvedDurations = {};
    resolvedV.forEach((u, i) => { const d = b.durations[b.videoUrls[i]]; if (d) resolvedDurations[u] = d; });
    resolvedS.forEach((u, i) => { const d = b.durations[b.scriptUrls[i]]; if (d) resolvedDurations[u] = d; });
    groups.push({
      name: gname,
      videoUrls: resolvedV,
      scriptUrls: resolvedS,
      scriptAuthors: resolvedAuthors,
      filenames: resolvedFilenames,
      setLabels: resolvedSetLabels,
      sizes: resolvedSizes,
      bundlePlan: resolvedPlan,
      alternates: resolvedAlternates,
      durations: resolvedDurations,
      inheritMultiAxis: (parsed.groupState && parsed.groupState.inheritAxes[gname] !== false),
      displayName: (parsed.groupState && parsed.groupState.altNames && parsed.groupState.altNames[gname]) || "",
    });
  }

  // The library already holds this video: the scripts go alone, into that
  // work's folder, where organize reconciles them (new axes / variants).
  const mergeInto = panel._mergeInto || "";
  if (mergeInto) {
    for (const g of groups) { g.videoUrls = []; g.alternates = {}; }
  }
  const liveGroups = groups.filter((g) => g.videoUrls.length || g.scriptUrls.length);

  if (liveGroups.length === 0) {
    sendBtn.textContent = "Nothing selected!";
    setTimeout(() => { sendBtn.disabled = false; sendBtn.textContent = "Send to FunPairDL"; }, 2000);
    return { sent: 0, failed: 0, error: "nothing_selected" };
  }

  sendBtn.textContent = "Sending...";
  const result = await sendPairToServer({
    title: parsed.title, groups: liveGroups, mergeInto,
    preferredResolution, autoRename,
    sourceUrl: parsed.sourceUrl || location.href,
    otherLinks: parsed.otherLinks || [],
  });

  if (result.success) {
    sendBtn.textContent = "Sent!";
    sendBtn.classList.add("funpairdl-success");
    setTimeout(() => {
      panel.classList.remove("funpairdl-panel-open");
      setTimeout(() => { if (panel.parentNode) panel.remove(); }, 300);
    }, 1500);
    return { sent: 1, failed: 0, pairIds: result.pair_id ? [result.pair_id] : [] };
  }
  sendBtn.textContent = `Error: ${result.error}`;
  sendBtn.classList.add("funpairdl-error");
  setTimeout(() => {
    sendBtn.textContent = "Send to FunPairDL";
    sendBtn.classList.remove("funpairdl-error");
    sendBtn.disabled = false;
  }, 3000);
  return { sent: 0, failed: 1, error: result.error || "send_failed" };
}

// Where a collection row was parsed from, by its checkbox name:
// "sv-3"/"ss-3" → section 3, "cv"/"cs" → the Comments block.
function _collectionItemOrigin(name) {
  const m = /^s([vs])-(\d+)$/.exec(name || "");
  if (m) return { kind: m[1] === "v" ? "video" : "script", section: m[2] };
  if (name === "cv") return { kind: "video", section: "comments" };
  if (name === "cs") return { kind: "script", section: "comments" };
  return null;
}

// Pure: group checked collection rows by the section they should be sent
// with — their parsed section unless a drag moved them (`overrides` maps
// row key → target section id). Returns { sectionId: { videos, scripts } }
// with each entry as { name, value, key }.
function _bucketCollectionInputs(entries, overrides) {
  const buckets = {};
  for (const { name, value, section } of entries) {
    const origin = _collectionItemOrigin(name);
    if (!origin) continue;
    const key = `${name}-${value}`;
    const moved = overrides && overrides[key];
    // Precedence: an explicit drag move, then the section the row's DOM sits
    // in (comment rows render inside per-post groups), then the parsed origin.
    let target = origin.section;
    if (moved !== undefined && moved !== null) target = moved;
    else if (section !== undefined && section !== null) target = section;
    target = String(target);
    if (!buckets[target]) buckets[target] = { videos: [], scripts: [] };
    buckets[target][origin.kind === "video" ? "videos" : "scripts"]
      .push({ name, value: parseInt(value), key });
  }
  return buckets;
}

function _collectionRowObject(parsed, name, value) {
  const origin = _collectionItemOrigin(name);
  if (!origin) return null;
  if (origin.section === "comments") {
    return origin.kind === "video" ? parsed.commentVideos[value] : parsed.commentScripts[value];
  }
  const section = parsed.sections[parseInt(origin.section)];
  if (!section) return null;
  return origin.kind === "video" ? section.videos[value] : section.scripts[value];
}

async function handleCollectionSend(panel, parsed, sendBtn, preferredResolution, autoRename) {
  const pairs = [];

  // Checked rows, bucketed by the section they sit in now (drag moves
  // included). Every row keeps its original checkbox name/value, so probe
  // results and bundle dropdowns stay attached wherever it was dropped.
  const checked = [...panel.querySelectorAll('.funpairdl-item input[type="checkbox"][name]:checked')]
    .map((cb) => {
      const group = cb.closest(".funpairdl-section-group");
      return { name: cb.name, value: cb.value, section: group ? group.dataset.section : undefined };
    });
  const buckets = _bucketCollectionInputs(checked, parsed.sectionOverride || {});
  // Sections in on-screen order: OP sections, user groups, comment groups.
  const targets = [...panel.querySelectorAll(".funpairdl-section-group")].map((g) => g.dataset.section);
  const bundlePlanAll = panel._bundlePlan || {};

  for (const target of targets) {
    const bucket = buckets[target];
    if (!bucket) continue;
    const sectionCb = panel.querySelector(`.funpairdl-section-cb[data-section="${target}"]`);
    if (!sectionCb || !sectionCb.checked) continue;

    const videoUrls = [];
    const scriptUrls = [];
    const scriptAuthorMap = {};
    const filenameMap = {};
    const bundlePlan = {};
    const alternates = {};

    for (const row of bucket.videos) {
      const v = _collectionRowObject(parsed, row.name, row.value);
      if (!v) continue;
      const bundleCbs = panel.querySelectorAll(`.funpairdl-bundle-cb[data-probe-key="${row.key}"]`);
      if (bundleCbs.length > 0) {
        bundleCbs.forEach((bcb) => {
          if (bcb.checked) {
            const realName = bcb.dataset.fileName || "";
            const fn = realName.toLowerCase();
            if (realName) filenameMap[bcb.dataset.fileUrl] = realName;
            if (fn.endsWith(".funscript")) scriptUrls.push(bcb.dataset.fileUrl);
            else videoUrls.push(bcb.dataset.fileUrl);
            const alts = panel._alternates && panel._alternates[bcb.dataset.fileUrl];
            if (alts && alts.length) alternates[bcb.dataset.fileUrl] = [...alts];
            if (bundlePlanAll[bcb.dataset.fileUrl]) bundlePlan[bcb.dataset.fileUrl] = bundlePlanAll[bcb.dataset.fileUrl];
          }
        });
      } else {
        // Probe may have revealed the real filename for a file-locker link
        // (pixeldrain /u/, mega /file/, gofile) whose URL is a random id —
        // record it keyed by the SAME URL we push so the backend names the
        // item and its off-slot prober still fires despite the seeded size.
        if (v.probedFilename) filenameMap[v.url] = v.probedFilename;
        if ((v.probedFilename || "").toLowerCase().endsWith(".funscript")) {
          // Probe revealed this "video" link is actually a funscript — route it
          // to scripts so it pairs instead of becoming an orphaned video.
          scriptUrls.push(v.url);
        } else {
          videoUrls.push(v.url);
          if (panel._alternates && panel._alternates[v.url]) alternates[v.url] = [...panel._alternates[v.url]];
        }
      }
    }

    for (const row of bucket.scripts) {
      const script = _collectionRowObject(parsed, row.name, row.value);
      if (!script) continue;
      scriptUrls.push(script.url);
      if (script.author) scriptAuthorMap[script.url] = script.author;
      // Real script name for the backend's split matching (see handleSingleSend).
      if (script.filename && !script.isExternal) filenameMap[script.url] = script.filename;
    }

    // The library already holds this section's video: only its scripts go,
    // into that work.
    const mergeInto = (panel._sectionMerge || {})[target] || "";
    if (mergeInto) {
      videoUrls.length = 0;
      for (const k of Object.keys(alternates)) delete alternates[k];
    }

    if (videoUrls.length === 0 && scriptUrls.length === 0) continue;

    const pairName = _collectionPairName(parsed, target);

    // Merge into existing pair with same name
    const existing = pairs.find((p) => p.name === pairName);
    if (existing) {
      existing.videoUrls.push(...videoUrls);
      existing.scriptUrls.push(...scriptUrls);
      Object.assign(existing.scriptAuthorMap, scriptAuthorMap);
      Object.assign(existing.filenameMap, filenameMap);
      Object.assign(existing.bundlePlan, bundlePlan);
      Object.assign(existing.alternates, alternates);
      if (!existing.mergeInto) existing.mergeInto = mergeInto;
    } else {
      pairs.push({ name: pairName, videoUrls, scriptUrls, scriptAuthorMap, filenameMap, bundlePlan, alternates, mergeInto });
    }
  }

  if (pairs.length === 0) {
    sendBtn.textContent = "Nothing selected!";
    setTimeout(() => { sendBtn.disabled = false; updateSendButton(panel, parsed); }, 2000);
    return { sent: 0, failed: 0, error: "nothing_selected" };
  }

  sendBtn.textContent = `Resolving URLs (0/${pairs.length})...`;

  let sentCount = 0;
  let failCount = 0;
  const sentPairIds = [];

  for (let i = 0; i < pairs.length; i++) {
    const p = pairs[i];
    sendBtn.textContent = `Resolving (${i + 1}/${pairs.length})...`;
    const [resolvedV, resolvedS] = await Promise.all([
      resolveAllUrls(p.videoUrls), resolveAllUrls(p.scriptUrls),
    ]);

    // Map resolved URLs to authors
    const resolvedAuthors = {};
    if (p.scriptAuthorMap) {
      for (let j = 0; j < p.scriptUrls.length; j++) {
        const author = p.scriptAuthorMap[p.scriptUrls[j]];
        if (author) resolvedAuthors[resolvedS[j]] = author;
      }
    }

    // Re-key real filenames onto resolved URLs (backend stores by resolved URL)
    const resolvedFilenames = {};
    if (p.filenameMap) {
      resolvedV.forEach((u, j) => { if (p.filenameMap[p.videoUrls[j]]) resolvedFilenames[u] = p.filenameMap[p.videoUrls[j]]; });
      resolvedS.forEach((u, j) => { if (p.filenameMap[p.scriptUrls[j]]) resolvedFilenames[u] = p.filenameMap[p.scriptUrls[j]]; });
    }

    // Probed byte sizes keyed by resolved URL (backend seeds total_bytes)
    const resolvedSizes = {};
    resolvedV.forEach((u, j) => { const sz = _probedSizeFor(p.videoUrls[j], u); if (sz > 0) resolvedSizes[u] = sz; });
    resolvedS.forEach((u, j) => { const sz = _probedSizeFor(p.scriptUrls[j], u); if (sz > 0) resolvedSizes[u] = sz; });

    const resolvedAlternates = {};
    resolvedV.forEach((u, j) => { const alts = (p.alternates || {})[p.videoUrls[j]]; if (alts && alts.length) resolvedAlternates[u] = alts; });

    sendBtn.textContent = `Sending (${i + 1}/${pairs.length})...`;
    const result = await sendPairToServer({
      title: p.name, videoUrls: resolvedV, scriptUrls: resolvedS,
      preferredResolution, scriptAuthors: resolvedAuthors, autoRename,
      filenames: resolvedFilenames,
      sizes: resolvedSizes,
      bundlePlan: p.bundlePlan || {},
      alternates: resolvedAlternates,
      mergeInto: p.mergeInto || "",
      sourceUrl: parsed.sourceUrl || location.href,
      otherLinks: parsed.otherLinks || [],
    });

    if (result.success) {
      sentCount++;
      if (result.pair_id) sentPairIds.push(result.pair_id);
    } else {
      failCount++;
    }
  }

  if (failCount === 0) {
    sendBtn.textContent = `Sent ${sentCount} pairs!`;
    sendBtn.classList.add("funpairdl-success");
    setTimeout(() => {
      panel.classList.remove("funpairdl-panel-open");
      setTimeout(() => { if (panel.parentNode) panel.remove(); }, 300);
    }, 2000);
  } else {
    sendBtn.textContent = `${sentCount} sent, ${failCount} failed`;
    sendBtn.classList.add("funpairdl-error");
    setTimeout(() => {
      sendBtn.classList.remove("funpairdl-error");
      sendBtn.disabled = false;
      updateSendButton(panel, parsed);
    }, 3000);
  }
  return { sent: sentCount, failed: failCount, pairIds: sentPairIds };
}


// ─── Send decisions (Settings → Send decisions) ───
// What the panel settles by itself before a send: which of several links
// to one video is downloaded (the rest become fallbacks), whether the
// library already holds the work (then only the scripts go, into it), and
// whether other scripters' scripts are collected. Defaults come from the
// app's settings; the batch overlay's header can override them per session.

const _SEND_PREF_DEFAULTS = {
  video_pick_mode: "smallest", encode_vs_variant: "ask", collect_other_authors: true,
  merge_into_library: true, batch_skip_identical: true,
  dead_video_action: "delete", vr_versions: "flat",
};
const PROBE_SETTLE_TIMEOUT_MS = 20000;
const PROBE_HARD_DEADLINE_MS = 300000;
const VIDEO_PLAN_DEBOUNCE_MS = 700;
let _sendPrefsPromise = null;

function _loadSendPrefs(force) {
  if (!_sendPrefsPromise || force) {
    _sendPrefsPromise = Promise.resolve()
      .then(() => _sendMsg("get-config", {}))
      .then((cfg) => ({ ..._SEND_PREF_DEFAULTS, ...((cfg && !cfg._error) ? cfg : {}) }))
      .catch(() => ({ ..._SEND_PREF_DEFAULTS }));
  }
  return _sendPrefsPromise;
}

// The settings, overridden by whatever the overlay header currently says.
function _currentPrefs(base) {
  const p = { ...(base || _SEND_PREF_DEFAULTS) };
  const pick = document.getElementById("funpairdl-pick-mode");
  if (pick) p.video_pick_mode = pick.value;
  const oa = document.getElementById("funpairdl-other-authors");
  if (oa) p.collect_other_authors = oa.checked;
  const res = document.getElementById("funpairdl-resolution");
  p.min_resolution = res ? res.value : "best";
  return p;
}

// A checkbox changed by the plan, not the user: change listeners still run
// (select-all sync, work plan), but the row is not marked as touched.
function _setChecked(panel, cb, val) {
  if (!cb || cb.checked === !!val) return;
  panel._silent = (panel._silent || 0) + 1;
  cb.checked = !!val;
  try { cb.dispatchEvent(new Event("change", { bubbles: true })); }
  finally { panel._silent -= 1; }
}

// A row the user (un)ticked keeps that state through every re-plan.
function _watchUserTouches(panel) {
  if (panel._touchWatch) return;
  panel._touchWatch = true;
  panel.addEventListener("change", (e) => {
    if (panel._silent) return;
    const row = e.target && e.target.closest && e.target.closest(".funpairdl-item, .funpairdl-bundle-file");
    if (row) row.dataset.touched = "1";
  });
}

function _setRowTag(row, cls, text, title) {
  if (!row) return;
  let tag = row.querySelector(".funpairdl-tag-vrole");
  if (!text) { if (tag) tag.remove(); return; }
  if (!tag) {
    tag = document.createElement("span");
    const size = row.querySelector(".funpairdl-size");
    if (size) size.before(tag); else row.appendChild(tag);
  }
  tag.className = `funpairdl-tag-vrole funpairdl-vrole-${cls}`;
  tag.textContent = text;
  tag.title = title || "";
}

function _setPanelNote(panel, html) {
  const body = panel.querySelector(".funpairdl-panel-body") || panel;
  let note = body.querySelector(":scope > .funpairdl-panel-note");
  if (!html) { if (note) note.remove(); return; }
  if (!note) {
    note = document.createElement("div");
    note.className = "funpairdl-panel-note";
    body.prepend(note);
  }
  note.innerHTML = html;
}

// ── probe bookkeeping: the decisions wait for every probe to answer ──
function _probeBegin(panel, key) {
  if (!panel._probePending) panel._probePending = new Set();
  panel._probePending.add(key);
}

function _probeEnd(panel, parsed, key) {
  if (!panel._probePending) return;
  panel._probePending.delete(key);
  if (panel._probePending.size === 0) _onProbesSettled(panel, parsed);
}

// Probes still out, until the hard deadline: a slow host's answer can
// change the pick, so nothing is settled before it arrives; one that never
// answers stops blocking at the deadline.
function _probesPending(panel) {
  return !!(panel._probePending && panel._probePending.size > 0
            && Date.now() < (panel._probeDeadline || 0));
}

function _onProbesSettled(panel, parsed) {
  if (panel._settleTimer) clearTimeout(panel._settleTimer);
  panel._settleTimer = setTimeout(async () => {
    if (!panel.parentNode) return;
    try { await _refreshVideoPlan(panel, parsed); } catch (e) {}
    // The early timeout shows a first plan; the decisions wait for the rest.
    if (_probesPending(panel)) return;
    panel._probesSettled = true;
    // Now the work plan may set script-less videos aside, and the video
    // plan re-reads which rows are in play.
    try { await _refreshWorkPlan(panel, parsed); } catch (e) {}
    panel._videoPlanKey = null;
    try { await _refreshVideoPlan(panel, parsed); } catch (e) {}
    try { await _runLibraryLookup(panel, parsed); } catch (e) {}
    // The attachments' sizes may land after the last plan: check again.
    try { _dedupePackScripts(panel, parsed); } catch (e) {}
    panel.dispatchEvent(new CustomEvent("fpdl-settled"));
  }, 900);
}

// ── video plan: one download per video ──
// Candidates: every plain video row, a folder/list link whose probe failed
// (it can't be opened, so it is one dead link), and the video file of a
// folder/list that holds exactly one — a pack of "Work.mp4 + its scripts"
// next to a streaming link of the same Work is two sources of one video.
// A pack of several videos is several works: it is planned in its own
// dropdown. `section` is the collection section a row was parsed into.
function _videoRowsForPlan(panel, parsed) {
  const out = [];
  // A post linking a folder and a sub-folder of it lists the same files
  // twice: one file is one candidate (as two, each was the other's
  // fallback, and the second listing's "fallback" unticked the first's).
  const seenFiles = new Set();
  const push = (v, key, section) => {
    if (!v) return;
    const row = panel.querySelector(`.funpairdl-item[data-key="${key}"]`);
    if (!row) return;
    const src = _planSource(parsed, key, v);
    const bundleCbs = [...panel.querySelectorAll(`.funpairdl-bundle-cb[data-probe-key="${key}"]`)];
    if (bundleCbs.length) {
      // Every video file of a pack is a candidate of its own: a folder of
      // eleven animations is eleven videos, and a streaming link beside it
      // is a copy of the one it names.
      const vids = bundleCbs.filter((cb) => _isVideoFileName(cb.dataset.fileName || ""));
      for (const cb of vids) {
        const fileUrl = cb.dataset.fileUrl || "";
        if (fileUrl && seenFiles.has(fileUrl)) continue;
        seenFiles.add(fileUrl);
        out.push({
          v: { url: fileUrl, probedFilename: cb.dataset.fileName || "", label: cb.dataset.fileName || "",
               probedSize: _probeSizeEntry(fileUrl), source: v.source, priority: v.priority, pack: v.url,
               // What the host listing recorded (MEGA keeps length and frame size).
               probedDuration: Number(cb.dataset.duration) || 0,
               probedWidth: Number(cb.dataset.width) || 0, probedHeight: Number(cb.dataset.height) || 0 },
          row, key, section, bundleCb: cb, src, packVideos: vids.length,
        });
      }
      return;
    }
    if ((v.isBundle || v.probedIsBundle || isBundleUrl(v.url)) && !v.probeFailed) return;
    out.push({ v, row, key, section, src });
  };
  if (parsed.mode === "collection") {
    (parsed.sections || []).forEach((sec, si) => sec.videos.forEach((v, vi) => push(v, `sv-${si}-${vi}`, String(si))));
    (parsed.commentVideos || []).forEach((v, i) => push(v, `cv-${i}`, "comments"));
  } else {
    (parsed.videos || []).forEach((v, i) => push(v, `video-${i}`, ""));
  }
  return out;
}

// Pure: a pack file that is a video (not a script, a readme or a cover).
function _isVideoFileName(name) {
  return /\.(mp4|mkv|webm|mov|avi|m4v|wmv|flv|ts)$/i.test(name || "");
}

// Pure: the scripts of the panel's packs ([{name, key, duration}], key =
// the pack's link) as video-plan scripts. "pack": a folder's scripts name
// its own works — an uploader's whole archive holds one for each — so they
// don't say a file is the post's. A folder of scripts alone ("Download
// scripts on MEGA") is where the post keeps its own: those do. (S092's sat
// beside the scripter's archive; the archive's Lauma script made Lauma the
// post's video, and the post was merged into the library's Lauma.)
function _packPlanScripts(files) {
  const withVideos = new Set(files.filter((f) => _isVideoFileName(f.name)).map((f) => f.key));
  return files
    .filter((f) => /\.funscript$/i.test(f.name))
    .map((f) => ({ name: f.name, duration: f.duration, pack: withVideos.has(f.key) }));
}

// Pure: how the plan treats a candidate's origin. A comment link is "OP"
// when its own group carries scripts: the commenter posted another work
// with its scripts (a compilation), not a mirror of the post's video.
function _planSource(parsed, key, v) {
  if (!v || v.source === "OP") return "OP";
  const gs = parsed && parsed.groupState;
  const g = gs && gs.itemGroup && gs.itemGroup[key];
  if (!g || g === "Main" || parsed.mode === "collection") return "comment";
  const hasScripts = (parsed.scripts || []).some((s, i) => gs.itemGroup[`script-${i}`] === g);
  return hasScripts ? "OP" : "comment";
}

// The checkbox that decides whether a plan candidate is downloaded.
function _candidateCb(r) {
  return r.bundleCb || r.row.querySelector('input[type="checkbox"][name]');
}

// Pure: the bytes a download of this link will fetch at the resolution
// setting — the format of exactly that height, else the best one (what the
// yt-dlp provider picks). 0 when the probe listed no sized formats.
function _expectedSize(formats, pref) {
  const fmts = (formats || []).filter((f) => Number(f.size) > 0);
  if (!fmts.length) return 0;
  const target = parseInt(pref, 10);
  if (target) {
    const exact = fmts.filter((f) => Number(f.height) === target);
    if (exact.length) return Number(exact[exact.length - 1].size);
  }
  return Number(fmts[fmts.length - 1].size);
}

// Pure: why a link can't be downloaded, from its probe error —
// "gone" (the video no longer exists there), "paid" (supporters/subscribers
// only), "unsupported" (the downloader has no way into that site yet),
// "notvideo" (a page that holds no video), else "error" (possibly transient).
function _deadKind(err) {
  const e = String(err || "");
  if (/paid content|supporters? only|subscription|supporter plan/i.test(e)) return "paid";
  if (/not a video/i.test(e)) return "notvideo";
  if (/unsupported url/i.test(e)) return "unsupported";
  if (/\b(404|410)\b|not found|no longer|removed|deleted|expired|no video could be found/i.test(e)) return "gone";
  if (/\b403\b|forbidden/i.test(e)) return "forbidden";
  return "error";
}

// Plain words for why a link can't be downloaded.
function _deadReason(err) {
  return {
    gone: "影片已失效", paid: "付費內容", unsupported: "下載器還不支援這個網站",
    notvideo: "不是影片頁", forbidden: "被拒絕存取", error: "無法讀取",
  }[_deadKind(err)];
}

// The post's creator names: the title's leading "[Creator]" and the OP.
// A host title that adds one of them to the file's name is the same video.
function _postCredits(parsed) {
  const out = [];
  const m = /^\s*[\[【]([^\]】]{2,40})[\]】]/.exec((parsed && parsed.title) || "");
  if (m) out.push(m[1].trim());
  if (parsed && parsed.opUsername) out.push(parsed.opUsername);
  return out;
}

function _scriptRowsForLookup(panel, parsed) {
  const out = [];
  const push = (s, key, section) => {
    if (!s) return;
    const row = panel.querySelector(`.funpairdl-item[data-key="${key}"]`);
    if (row) out.push({ s, row, key, section });
  };
  if (parsed.mode === "collection") {
    (parsed.sections || []).forEach((sec, si) => sec.scripts.forEach((s, i) => push(s, `ss-${si}-${i}`, String(si))));
    (parsed.commentScripts || []).forEach((s, i) => push(s, `cs-${i}`, "comments"));
  } else {
    (parsed.scripts || []).forEach((s, i) => push(s, `script-${i}`, ""));
  }
  return out;
}

function _scheduleVideoPlan(panel, parsed) {
  if (panel._videoPlanTimer) clearTimeout(panel._videoPlanTimer);
  panel._videoPlanTimer = setTimeout(() => { _refreshVideoPlan(panel, parsed); }, VIDEO_PLAN_DEBOUNCE_MS);
}

// Pure: the candidate sets planned separately. A single post is one plan;
// a collection plans each OP section alone — each section is its own work,
// and a cross-section "mirror" would strip a section of its video. The
// comment blocks of a collection are left to the user.
function _videoPlanScopes(rows, mode) {
  if (mode !== "collection") return rows.length ? [rows] : [];
  const by = new Map();
  for (const r of rows) {
    if (r.section === "comments") continue;
    if (!by.has(r.section)) by.set(r.section, []);
    by.get(r.section).push(r);
  }
  return [...by.values()];
}

async function _refreshVideoPlan(panel, parsed) {
  const rows = _videoRowsForPlan(panel, parsed);
  const scopes = _videoPlanScopes(rows, parsed.mode);
  if (scopes.length === 0) return;
  const prefs = _currentPrefs(await _loadSendPrefs());
  const spec = (v, src) => ({
    url: v.url, name: v.probedFilename || "",
    source: src || (v.source === "OP" ? "OP" : "comment"),
    size: _expectedSize(v.probedFormats, prefs.min_resolution) || v.probedSize || _probeSizeEntry(v.url) || 0,
    height: v.probedHeight || 0,
    width: v.probedWidth || 0,
    duration: v.probedDuration || null,
    priority: Number(v.priority) || 99,
    failed: !!v.probeFailed,
    pack: v.pack || "",
  });
  const credits = _postCredits(parsed);
  const planScripts = (parsed.mode === "collection"
    ? [...(parsed.sections || []).flatMap((sec) => sec.scripts), ...(parsed.commentScripts || [])]
    : (parsed.scripts || [])).map((s) => ({ name: s.filename || "", duration: s.probedDuration || 0 }));
  // A pack's own scripts name its works too ("<Song> [<iwara id>].funscript"
  // beside the folder's "<Song> [<iwara id>].mp4"): without them a folder of
  // renders looked script-less, and two dances to one song a second apart
  // were taken for one video on two hosts.
  planScripts.push(..._packPlanScripts([...panel.querySelectorAll(".funpairdl-bundle-cb")]
    .map((cb) => ({ name: cb.dataset.fileName || "", key: cb.dataset.probeKey,
                    duration: Number(cb.dataset.duration) || 0 }))));
  const decisions = panel._encodeDecisions || {};
  const specs = scopes.map((sc) => sc.map(({ v, src }) => spec(v, src)));
  const key = JSON.stringify([specs, prefs.video_pick_mode, prefs.min_resolution,
                              prefs.encode_vs_variant, decisions, !!panel._mergeInto,
                              Object.keys(panel._sectionMerge || {}), credits, planScripts]);
  if (panel._videoPlanKey === key) return;
  const seq = (panel._videoPlanSeq = (panel._videoPlanSeq || 0) + 1);
  const plans = [];
  for (let i = 0; i < scopes.length; i++) {
    let plan = null;
    try {
      plan = await _sendMsg("video-plan", {
        videos: specs[i], pick_mode: prefs.video_pick_mode, min_resolution: prefs.min_resolution,
        encode_vs_variant: prefs.encode_vs_variant, decisions, credits,
        // The post's title and scripts name its works and give their
        // lengths: a reply's link for a script no OP link covers is that
        // work's video, not "unrelated".
        title: parsed.title || "", scripts: planScripts,
      });
    } catch (e) { plan = null; }
    if (seq !== panel._videoPlanSeq) return;
    if (!plan || !plan.roles) return;
    plans.push({ rows: scopes[i], plan });
  }
  panel._videoPlanKey = key;
  _applyVideoPlan(panel, parsed, plans);
}

// Pure: the candidates of one scope the plan may act on. A collection
// section starts with only its first video ticked (the rest are usually a
// music source or a preview), so the plan only settles that video: its
// mirrors become fallbacks, a dead link is unticked; other links are left
// as they are.
function _planScopeRows(rows, plan, mode) {
  if (mode !== "collection") return rows;
  const def = rows.find((r) => /^sv-\d+-0$/.test(r.key));
  if (!def) return [];
  const g = (plan.groups || []).find((gr) => gr.members && Object.prototype.hasOwnProperty.call(gr.members, def.v.url));
  if (!g) return [def];
  return rows.filter((r) => Object.prototype.hasOwnProperty.call(g.members, r.v.url));
}

function _applyVideoPlan(panel, parsed, plans) {
  const merged = { roles: {}, ambiguous: [], groups: [] };
  panel._alternates = {};
  // Every video row, bundles included, for the "preview beside a pack" test.
  const allVideos = (parsed.mode === "collection"
    ? [...(parsed.sections || []).flatMap((sec) => sec.videos), ...(parsed.commentVideos || [])]
    : (parsed.videos || [])).map((v) => ({ v }));
  for (const { rows, plan } of plans) {
    const scoped = _planScopeRows(rows, plan, parsed.mode);
    const inScope = new Set(scoped.map((r) => r.v.url));
    const groupOf = {};
    for (const g of plan.groups || []) {
      if (!Object.keys(g.members || {}).some((u) => inScope.has(u))) continue;
      merged.groups.push(g);
      for (const u of Object.keys(g.members || {})) groupOf[u] = g;
      if (g.chosen && (g.alternates || []).length) panel._alternates[g.chosen] = [...g.alternates];
    }
    for (const a of plan.ambiguous || []) if (inScope.has(a.url)) merged.ambiguous.push(a);
    for (const r of scoped) {
      const { v, row } = r;
      const role = plan.roles[v.url] || "chosen";
      merged.roles[v.url] = role;
      // A pack file's own row (the work plan tags it); a pack of several
      // videos also carries the plan's tag per file.
      const fileRow = r.bundleCb ? (r.bundleCb.closest(".funpairdl-bundle-file") || row) : row;
      const tagRow = r.bundleCb && r.packVideos > 1 ? fileRow : row;
      // The work plan set a script-less video aside: that stands.
      if (fileRow.dataset.scriptless && role !== "dead") continue;
      const g = groupOf[v.url] || {};
      let text = "", cls = role, title = g.reason || "";
      if (role === "chosen") text = (g.alternates || []).length ? "✔ 下載這個" : "";
      else if (role === "alternate") { text = "備援"; title = title || "同一影片的另一個來源；首選失敗時才會用"; }
      else if (role === "variant") text = g.tag ? `變體 (${g.tag})` : "變體";
      else if (role === "ambiguous") { text = "待決定"; title = "另一編碼還是另一個版本？下方選一個"; }
      else if (role === "unrelated") { text = "非本作品?"; title = title || "名稱與帖子的作品對不上；要的話自己勾"; }
      else if (role === "format") {
        text = `略過（${g.tag || "VR"} 版）`; cls = "unrelated";
        title = title || "同一影片的另一種觀看版本；設定 → One video in 2D and VR 決定下載哪一種";
      }
      else if (role === "dead" || (role === "unrelated" && v.probeFailed)) {
        text = `無法下載（${_deadReason(v.probeError)}）`; cls = "unrelated";
        title = v.probeError || "探測失敗，下載也會失敗";
      }
      if (r.bundleCb) {
        // The pack's video file: its row stays (the pack's scripts still go).
        if (role === "chosen") text = (g.alternates || []).length ? "✔ 下載合集裡的影片" : "";
        else if (role === "alternate") { text = "合集影片＝備援"; title = "合集裡的影片和另一個連結是同一支；首選失敗時才會用"; }
      }
      // The library holds this work (a collection: this section's work).
      const inLib = panel._mergeInto || (panel._sectionMerge || {})[r.section] || "";
      if (inLib) { text = "已在庫"; cls = "inlib"; title = "媒體庫已有這支影片，不下載"; }
      let want = !inLib && (role === "chosen" || role === "variant");
      // A tweet linked beside a pack (folder) of the real files is a preview:
      // yt-dlp finds no video in it, or a low-res clip.
      if (want && !r.bundleCb && /(^|\.)(x\.com|twitter\.com)$/i.test((() => { try { return new URL(v.url).hostname; } catch (e) { return ""; } })())
          && allVideos.some(({ v: o }) => o !== v && (o.isBundle || o.probedIsBundle || isBundleUrl(o.url)))) {
        want = false;
        text = "預覽（合集在下）"; cls = "unrelated"; title = "推文旁邊有完整檔案的合集；要這支的話自己勾";
      }
      _setRowTag(tagRow, cls, text, title);
      if (r.bundleCb) {
        if (!(fileRow && fileRow.dataset.touched)) _setChecked(panel, r.bundleCb, want);
        const rowCb = row.querySelector('input[type="checkbox"][name]');
        if (want && rowCb && !rowCb.checked && !row.dataset.touched) _setChecked(panel, rowCb, true);
      } else {
        const cb = row.querySelector('input[type="checkbox"][name]');
        if (cb && !row.dataset.touched) _setChecked(panel, cb, want);
      }
      const ask = role === "ambiguous" ? (plan.ambiguous || []).find((a) => a.url === v.url) : null;
      _renderAskRow(panel, parsed, tagRow, v, ask);
    }
  }
  panel._videoPlan = merged;
  if (parsed.mode !== "collection") {
    _pullRescuesIntoMain(panel, parsed, plans, merged.roles);
    _untickOtherWorksScripts(panel, merged.roles);
  }
  _dedupePackScripts(panel, parsed);
  panel.dispatchEvent(new CustomEvent("fpdl-plan-applied"));
}

// A reply's link the plan made the post's video (the OP's died, or a
// script's video was never linked) joins Main, with a reply's script of its
// length: Main is what the pairing preview reads and what pairs at send —
// left in its comment group it was paired with nothing and set aside.
function _pullRescuesIntoMain(panel, parsed, plans, roles) {
  const gs = parsed.groupState;
  if (!gs || !gs.itemGroup) return;
  const moved = [];
  for (const { rows } of plans) {
    for (const r of rows) {
      const role = roles[r.v.url];
      if (role !== "chosen" && role !== "variant") continue;
      if (r.src !== "comment" || r.row.dataset.touched) continue;
      if ((gs.itemGroup[r.key] || "Main") === "Main") continue;
      if (!moved.some((m) => m.row === r.row)) moved.push({ row: r.row, dur: r.v.probedDuration || 0 });
    }
  }
  for (const m of moved) {
    _moveItemToGroup(panel, parsed, m.row, "Main");
    if (!m.dur) continue;
    (parsed.scripts || []).forEach((s, i) => {
      const key = `script-${i}`;
      const g = gs.itemGroup[key] || "Main";
      const d = Number(s.probedDuration) || 0;
      if (g === "Main" || !d || Math.abs(d - m.dur) > Math.max(3, 0.02 * d)) return;
      // Only a group without a video of its own: that group's script
      // plays the rescued video.
      const groupHasVideo = (parsed.videos || []).some((v, k) => gs.itemGroup[`video-${k}`] === g);
      if (groupHasVideo) return;
      const row = panel.querySelector(`.funpairdl-item[data-key="${key}"]`);
      if (row && !row.dataset.touched) _moveItemToGroup(panel, parsed, row, "Main");
    });
  }
}

// Pure: a pack script's work name, for matching it with a pack video:
// the name without ".funscript", its axis and its "(Hardcore)" tags, in
// lowercase letters and digits only.
function _packWorkKey(name) {
  let s = String(name || "").replace(/\.funscript$/i, "");
  s = s.replace(/\.(pitch|roll|twist|surge|sway|suck|suckmanual|valve|l[0-9]|r[0-9]|v[0-9]|a[0-9])$/i, "");
  s = s.replace(/[\(\[（【][^\)\]）】]*[\)\]）】]/g, " ");
  return s.toLowerCase().replace(/[^a-z0-9\u3040-\u30ff\u3400-\u9fff]+/g, "");
}

// Pure: the first word of a file name, CamelCase split ("DracaeneStripSmash"
// → "dracaene", "Jubilee Reverse Cowgirl" → "jubilee").
function _firstWord(name) {
  const s = String(name || "").replace(/^[\[\(（【][^\]\)）】]*[\]\)）】]\s*/, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Za-z])(\d)/g, "$1 $2");
  const m = /[A-Za-z]+/.exec(s);
  return m ? m[0].toLowerCase() : "";
}

// A creator's archive linked from one work's post: the scripts that go
// with the archive's OTHER works (their videos the plan left out) stay
// home too.
function _untickOtherWorksScripts(panel, roles) {
  const byPack = new Map();
  panel.querySelectorAll(".funpairdl-bundle-cb").forEach((cb) => {
    const k = cb.dataset.probeKey;
    if (!byPack.has(k)) byPack.set(k, []);
    byPack.get(k).push(cb);
  });
  for (const cbs of byPack.values()) {
    const vids = cbs.filter((cb) => _isVideoFileName(cb.dataset.fileName || ""));
    if (vids.length < 2) continue;
    const out = {};
    for (const cb of vids) out[cb.dataset.fileName || ""] = roles[cb.dataset.fileUrl] === "unrelated";
    const others = new Set(_otherWorksFiles(cbs.map((cb) => cb.dataset.fileName || ""), out));
    for (const cb of cbs) {
      const name = cb.dataset.fileName || "";
      if (!others.has(name)) continue;
      const fileRow = cb.closest(".funpairdl-bundle-file");
      if (fileRow && fileRow.dataset.touched) continue;
      _setChecked(panel, cb, false);
      if (fileRow) fileRow.title = `${name}
合集裡另一部作品的${/\.funscript$/i.test(name) ? "腳本" : "檔案"}，不屬於這帖`;
    }
    // A folder none of whose videos is this post's (an uploader's whole
    // share): its loose files — audio, pictures — are not this post's either.
    const drop = new Set(_strayPackExtras(cbs.map((cb) => cb.dataset.fileName || ""), stems.map((v) => v.out)));
    for (const cb of cbs) {
      if (!drop.has(cb.dataset.fileName || "")) continue;
      const fileRow = cb.closest(".funpairdl-bundle-file");
      if (fileRow && fileRow.dataset.touched) continue;
      _setChecked(panel, cb, false);
      if (fileRow) fileRow.title = `${cb.dataset.fileName || ""}
合集裡沒有這帖的影片，這個檔也不屬於這帖`;
    }
  }
}

// Pure: the scripts and loose files (cover, project, heatmap) of a pack that
// go with its OTHER works — every video their name matches is one the plan
// left out (`videoOut`: {video file name: left out}). "Jubilee Reverse
// Cowgirl(Hardcore)" goes with "Jubilee4K60FPS.mp4": a name contains the
// other, or both start with the same word. An archive — most of its videos
// left out, at least three — keeps only the files of the post's own video:
// its scripts often share no name with their videos ("mira caught focus"
// beside "Hana-mira nude").
function _otherWorksFiles(names, videoOut) {
  const stems = Object.keys(videoOut).map((n) => {
    const name = n.replace(/\.[a-z0-9]{2,4}$/i, "");
    return { key: _packWorkKey(name), first: _firstWord(name), out: !!videoOut[n] };
  });
  const kept = stems.filter((v) => !v.out).length, out = stems.length - kept;
  const archive = kept > 0 && out >= 3 && out >= 2 * kept;
  return names.filter((n) => {
    if (!n || _isVideoFileName(n)) return false;
    const k = _packWorkKey(/\.funscript$/i.test(n) ? n : n.replace(/\.[a-z0-9]{2,4}$/i, ""));
    const fw = _firstWord(n);
    const hits = k.length < 4 ? [] : stems.filter((v) => v.key && (v.key.includes(k) || k.includes(v.key)
      || (fw.length >= 4 && v.first === fw)));
    if (archive) return !hits.some((v) => !v.out);
    return hits.length > 0 && hits.every((v) => v.out);
  });
}

// Pure: the files of a pack that are neither videos nor scripts, when every
// one of its videos is another work's (`videosOut`, one flag per video).
function _strayPackExtras(names, videosOut) {
  if (!videosOut.length || !videosOut.every(Boolean)) return [];
  return names.filter((n) => n && !/\.funscript$/i.test(n) && !_isVideoFileName(n));
}

// The parsed script behind a row key ("script-3", "ss-1-0", "cs-2").
function _scriptForKey(parsed, key) {
  let m = /^script-(\d+)$/.exec(key || "");
  if (m) return (parsed.scripts || [])[+m[1]];
  m = /^ss-(\d+)-(\d+)$/.exec(key || "");
  if (m) return ((parsed.sections || [])[+m[1]] || { scripts: [] }).scripts[+m[2]];
  m = /^cs-(\d+)$/.exec(key || "");
  if (m) return (parsed.commentScripts || [])[+m[1]];
  return null;
}

// Pure: which pack scripts repeat a ticked attachment — same axis, same
// byte size (funscript sizes are exact, so that is the same file).
// attached/pack: [{ axis, size }]; returns the pack entries' indexes.
function _duplicatePackScripts(attached, pack) {
  const have = new Set(attached.filter((a) => a.size > 0).map((a) => `${a.axis}|${a.size}`));
  const out = [];
  pack.forEach((p, i) => { if (p.size > 0 && have.has(`${p.axis}|${p.size}`)) out.push(i); });
  return out;
}

// A pack (folder/list) that repeats the post's attached scripts: the
// attachment is sent, the pack's copy stays home.
function _dedupePackScripts(panel, parsed) {
  const attached = [];
  panel.querySelectorAll('.funpairdl-item[data-kind="script"]').forEach((row) => {
    const cb = row.querySelector('input[type="checkbox"][name]');
    if (!cb || !cb.checked) return;
    const s = _scriptForKey(parsed, row.dataset.key);
    if (!s) return;
    const size = s.probedSize || _probeSizeEntry(s.resolvedUrl || "") || _probeSizeEntry(s.url) || 0;
    attached.push({ axis: detectAxis(s.filename || ""), size });
  });
  if (attached.length === 0) return;
  const packCbs = [...panel.querySelectorAll(".funpairdl-bundle-cb")]
    .filter((cb) => /\.funscript$/i.test(cb.dataset.fileName || ""));
  const pack = packCbs.map((cb) => ({ axis: detectAxis(cb.dataset.fileName || ""), size: _probeSizeEntry(cb.dataset.fileUrl || "") }));
  for (const i of _duplicatePackScripts(attached, pack)) {
    const cb = packCbs[i];
    const fileRow = cb.closest(".funpairdl-bundle-file");
    if (fileRow && fileRow.dataset.touched) continue;
    _setChecked(panel, cb, false);
    if (fileRow) fileRow.title = `${cb.dataset.fileName || ""}\n和帖子附件的腳本相同，略過`;
  }
}

// A link named only by a version word: the user says whether it is the same
// video re-encoded (a fallback) or another render (its own download).
function _renderAskRow(panel, parsed, row, v, ask) {
  const next = row.nextElementSibling;
  const existing = next && next.classList && next.classList.contains("funpairdl-ask-row") ? next : null;
  if (!ask) { if (existing) existing.remove(); return; }
  if (existing) return;
  const el = document.createElement("div");
  el.className = "funpairdl-ask-row";
  const name = v.probedFilename || v.label || v.url;
  el.innerHTML = `<span>「${escapeAttr(name)}」只比首選多了「${escapeAttr(ask.tag || "?")}」：</span>
    <button type="button" data-choice="reencode">同一影片的另一編碼（當備援）</button>
    <button type="button" data-choice="variant">另一個版本（獨立下載）</button>`;
  el.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-choice]");
    if (!b) return;
    e.preventDefault();
    e.stopPropagation();
    panel._encodeDecisions = panel._encodeDecisions || {};
    panel._encodeDecisions[v.url] = b.dataset.choice;
    el.remove();
    _scheduleVideoPlan(panel, parsed);
    panel.dispatchEvent(new CustomEvent("fpdl-decided"));
  });
  row.after(el);
}

// ── library lookup: is this work already on disk? ──
// One of the post's videos as the lookup reads it: its exact size finds a
// library work renamed since; its plan role says whether it is the post's
// own video (a variant in the library is another video).
function _lookupVideo(v, role) {
  return {
    url: v.url, resolved: v.resolvedUrl || "", duration: v.probedDuration || null,
    size: v.probedSize || _probeSizeEntry(v.url) || 0,
    name: v.probedFilename || v.label || "", role: role || "",
    pack: v.pack || "",
  };
}

async function _runLibraryLookup(panel, parsed) {
  if (panel._lookupDone) return;
  panel._lookupDone = true;
  const prefs = _currentPrefs(await _loadSendPrefs());
  if (!prefs.merge_into_library && !prefs.batch_skip_identical) return;
  if (parsed.mode === "collection") {
    await _runCollectionLookup(panel, parsed, prefs);
    return;
  }
  const rows = _videoRowsForPlan(panel, parsed);
  const roles = (panel._videoPlan && panel._videoPlan.roles) || {};
  const videos = rows
    .filter(({ v }) => roles[v.url] !== "unrelated")
    .map(({ v }) => _lookupVideo(v, roles[v.url]));
  const scriptRows = _scriptRowsForLookup(panel, parsed);
  const scripts = scriptRows.map(({ s }) => ({
    url: s.url, resolved: s.resolvedUrl || "", name: s.filename || "",
    size: s.probedSize || _probeSizeEntry(s.url) || 0,
    duration: s.probedDuration || null,
  }));
  let res = null;
  try { res = await _sendMsg("library-lookup", { title: parsed.title || "", videos, scripts }); }
  catch (e) { res = null; }
  panel._lookup = (res && !res._error) ? res : null;
  if (!panel._lookup || !panel._lookup.work) {
    panel.dispatchEvent(new CustomEvent("fpdl-lookup"));
    return;
  }
  const work = panel._lookup.work;
  // A folder that holds only scripts (the video failed last time) does not
  // have this work: the video is downloaded as usual and lands there. Nor
  // does a work found only through a file of the scripter's folder while
  // the post's own video is another length (their archive's other work):
  // downloaded as a work of its own, and the card asks.
  const viaFolder = !!panel._lookup.via_folder;
  const same = panel._lookup.same_content === true && !!work.video && !viaFolder;
  const merge = same && prefs.merge_into_library;
  if (merge) {
    panel._mergeInto = work.dir;
    for (const r of rows) {
      _setChecked(panel, _candidateCb(r), false);
      _setRowTag(r.row, "inlib", "已在庫", `媒體庫已有：${work.base}`);
      _renderAskRow(panel, parsed, r.row, {}, null);
    }
    // A bundle's video files stay home too; its scripts go unless the
    // folder already holds one of exactly that size (funscript sizes are
    // exact, so equal size is the same file).
    const diskSizes = new Set((panel._lookup.disk_scripts || []).map((d) => Number(d.size) || 0));
    panel._skippedIdentical = [];
    panel.querySelectorAll(".funpairdl-bundle-cb").forEach((cb) => {
      const fname = cb.dataset.fileName || "";
      if (!/\.funscript$/i.test(fname)) { _setChecked(panel, cb, false); return; }
      const sz = _probeSizeEntry(cb.dataset.fileUrl || "");
      if (sz && diskSizes.has(sz) && prefs.batch_skip_identical) {
        _setChecked(panel, cb, false);
        panel._skippedIdentical.push(fname);
      }
    });
  }
  if (!panel._skippedIdentical) panel._skippedIdentical = [];
  for (const { s, row } of scriptRows) {
    const verdict = panel._lookup.scripts[s.url] || "";
    const cb = row.querySelector('input[type="checkbox"][name]');
    if (verdict === "identical") {
      if (same && prefs.batch_skip_identical) {
        _setRowTag(row, "skip", "相同，略過", "媒體庫裡已有一模一樣的檔案");
        _setChecked(panel, cb, false);
        panel._skippedIdentical.push(s.filename || s.url);
      } else {
        // Sent with the rest (the work still needs its video); a finished
        // item of the earlier attempt is kept, not fetched again.
        _setRowTag(row, "skip", "資料夾已有", "媒體庫資料夾裡已有一模一樣的檔案；這個作品還缺影片，照常一起送出");
      }
    } else if (verdict === "changed" && same) {
      _setRowTag(row, "changed", "不同 → 變體", "同一軸已有另一版本，會存成 (作者) 變體");
    } else if (verdict === "new" && same) {
      _setRowTag(row, "new", "新增軸", "這個軸媒體庫還沒有");
    }
  }
  let note = "";
  if (viaFolder) note = `🗂 媒體庫的「${escapeAttr(work.base)}」只是從作者資料夾裡的檔案對到的，帖子自己的影片長度不同：照常下載成新作品，不併入`;
  else if (merge) note = `🗂 影片已在媒體庫「${escapeAttr(work.base)}」：只下載腳本，併入該作品`;
  else if (same) note = `🗂 媒體庫已有「${escapeAttr(work.base)}」（相同影片）；送出後會併入`;
  else if (panel._lookup.same_content === true) note = `🗂 媒體庫的「${escapeAttr(work.base)}」只有腳本、沒有影片（上次影片沒下載成功）：照常下載，補上影片`;
  else if (panel._lookup.same_content === false) note = `媒體庫有同名作品「${escapeAttr(work.base)}」但長度不同，視為不同作品`;
  else note = `媒體庫有同名作品「${escapeAttr(work.base)}」（長度未知，未合併）`;
  _setPanelNote(panel, note);
  panel.dispatchEvent(new CustomEvent("fpdl-lookup"));
}

// A collection is one work per section: each section is looked up alone.
// A section whose video the library already holds sends only its new
// scripts, into that work; with nothing new it sends nothing.
async function _runCollectionLookup(panel, parsed, prefs) {
  const rows = _videoRowsForPlan(panel, parsed);
  const roles = (panel._videoPlan && panel._videoPlan.roles) || {};
  const scriptRows = _scriptRowsForLookup(panel, parsed);
  panel._sectionMerge = {};
  panel._skippedIdentical = panel._skippedIdentical || [];
  const found = [];
  for (let si = 0; si < (parsed.sections || []).length; si++) {
    const sec = String(si);
    const vids = rows.filter((r) => r.section === sec && (_candidateCb(r) || {}).checked);
    if (vids.length === 0) continue;
    const scr = scriptRows.filter((x) => x.section === sec);
    const name = _collectionPairName(parsed, sec);
    let res = null;
    try {
      res = await _sendMsg("library-lookup", {
        title: name,
        videos: vids.map(({ v }) => _lookupVideo(v, roles[v.url])),
        scripts: scr.map(({ s }) => ({
          url: s.url, resolved: s.resolvedUrl || "", name: s.filename || "",
          size: s.probedSize || _probeSizeEntry(s.url) || 0, duration: s.probedDuration || null,
        })),
      });
    } catch (e) { res = null; }
    if (!panel.parentNode) return;
    if (!res || res._error || !res.work || res.same_content !== true || !res.work.video || res.via_folder) continue;
    found.push(res.work.base);
    if (prefs.merge_into_library) {
      panel._sectionMerge[sec] = res.work.dir;
      for (const r of vids) {
        _setChecked(panel, _candidateCb(r), false);
        _setRowTag(r.row, "inlib", "已在庫", `媒體庫已有：${res.work.base}`);
      }
    }
    for (const { s, row } of scr) {
      const verdict = (res.scripts || {})[s.url] || "";
      const cb = row.querySelector('input[type="checkbox"][name]');
      if (verdict === "identical") {
        _setRowTag(row, "skip", "相同，略過", "媒體庫裡已有一模一樣的檔案");
        if (prefs.batch_skip_identical && cb && cb.checked) {
          _setChecked(panel, cb, false);
          panel._skippedIdentical.push(`${name}：${s.filename || s.url}`);
        }
      } else if (verdict === "changed") {
        _setRowTag(row, "changed", "不同 → 變體", "同一軸已有另一版本，會存成 (作者) 變體");
      } else if (verdict === "new") {
        _setRowTag(row, "new", "新增軸", "這個軸媒體庫還沒有");
      }
    }
  }
  if (found.length) {
    const names = found.slice(0, 3).map((b) => `「${escapeAttr(b)}」`).join("、") + (found.length > 3 ? "…" : "");
    _setPanelNote(panel, `🗂 ${found.length} 個作品已在媒體庫 ${names}：影片不重抓，只補新的腳本`);
  }
  panel.dispatchEvent(new CustomEvent("fpdl-lookup"));
}

// ── other scripters' groups follow the setting ──
function _applyAuthorPolicy(panel, parsed, prefs) {
  if (!parsed || parsed.mode !== "single") return;
  const op = (parsed.opUsername || "").toLowerCase();
  const collect = prefs.collect_other_authors !== false;
  for (const g of parsed.autoGroups || []) {
    if (g.name === "Main" || !g.username) continue;
    if (op && g.username.toLowerCase() === op) continue;  // the OP's own follow-up
    const body = panel.querySelector(`.funpairdl-group-body[data-group="${g.name}"]`);
    if (!body) continue;
    body.querySelectorAll('.funpairdl-item input[type="checkbox"][name="script"]').forEach((cb) => {
      const row = cb.closest(".funpairdl-item");
      if (row && row.dataset.touched) return;
      _setChecked(panel, cb, collect);
    });
    const header = panel.querySelector(`.funpairdl-group-block[data-group="${g.name}"] .funpairdl-group-header`);
    if (header) {
      let tag = header.querySelector(".funpairdl-tag-vrole");
      if (!tag) {
        tag = document.createElement("span");
        tag.className = "funpairdl-tag-vrole";
        const src = header.querySelector(".funpairdl-group-source");
        if (src) src.after(tag); else header.appendChild(tag);
      }
      tag.className = `funpairdl-tag-vrole funpairdl-vrole-${collect ? "variant" : "unrelated"}`;
      tag.textContent = collect ? "其他作者 → 變體" : "其他作者（未收）";
    }
  }
}

// ── batch assessment: what still needs the user ──
// Pure: the open questions for one card, from a plain summary of its state.
function _batchDecisions(st) {
  const out = [];
  const weak = (b) => !!b && (_BASIS_RANK[b] ?? 0) <= _BASIS_RANK.duration;
  for (const a of st.ambiguous || []) {
    out.push({ kind: "ambiguous", text: `「${a.name || a.url}」是同一影片的另一編碼，還是另一個版本？（該列下方有按鈕）` });
  }
  if (st.workPlanSplit && weak(st.workBasis)) {
    out.push({ kind: "pairing", text: "這帖會拆成多個作品，但腳本與影片的配對是用順序或相似度猜的，請核對工作計畫" });
  }
  if ((st.bundleBasis || []).some(weak)) {
    out.push({ kind: "bundle", text: "合集裡的檔案分組是猜的，請核對子組" });
  }
  if (st.hasVideos && !st.checkedVideos && !st.mergeInto && !(st.gone && st.goneAction === "keep")) {
    let text = "沒有勾選任何影片來源";
    if (st.probeFailedAll) {
      text = `影片來源都無法下載${st.deadReasons ? `（${st.deadReasons}）` : ""}：只要腳本就送出這帖，不要就取消勾選`;
    } else if (st.deadReasons && st.otherLive) {
      text = `帖子的影片連結無法下載（${st.deadReasons}）；另有 ${st.otherLive} 個來源沒勾，確認是同一支影片就勾選，否則只送腳本`;
    }
    out.push({ kind: "novideo", text });
  }
  if (st.checkedScripts === 0 && st.checkedVideos > 0 && !st.mergeInto) {
    // The script sits behind a Patreon/fanbox link: a video alone is an
    // orphan in the library.
    out.push({ kind: "noscript", text: "這帖沒有可下載的腳本（只有影片）：送出只會下載影片，不要就取消勾選這帖" });
  }
  // Scripts alone (no video link at all) of several lengths are several
  // scenes: the queue files each as a work of its own — nothing to ask.
  if ((st.scriptLens || []).length >= 2 && st.hasVideos !== false) {
    const lens = st.scriptLens.map((c) => `${c.n} 支 ${formatDuration(c.dur)}`).join("、");
    const vid = st.videoDuration ? `，影片 ${formatDuration(st.videoDuration)}` : "";
    out.push({ kind: "scriptlen", text: `腳本長度不一致（${lens}${vid}）：不是同一支影片的腳本，請取消不屬於這支影片的` });
  }
  if ((st.scriptLens || []).length < 2 && _lengthMismatch(st.videoDuration, st.mainScriptDur)) {
    out.push({ kind: "videolen", text: `影片 ${formatDuration(st.videoDuration)} 和腳本 ${formatDuration(st.mainScriptDur)} 長度對不上（預告片或別的剪輯？）：確認影片來源，或取消影片只送腳本` });
  }
  if (st.libraryViaFolder) {
    // Never merged on that alone: three posts went into a scripter's other
    // work this way and their own videos were never fetched.
    out.push({ kind: "folderlib", text: `作者資料夾裡有一支是媒體庫的「${st.libraryViaFolder}」，但帖子自己的影片長度不同：照常下載成新作品。若其實就是同一部，取消勾選影片` });
  }
  if (st.otherAuthorCommentScripts > 0) {
    out.push({ kind: "comments", text: `留言區有 ${st.otherAuthorCommentScripts} 支腳本（合集帖），請拖到所屬作品或略過` });
  }
  return out;
}

// Pure: a video that cannot be the script's — the script runs past its
// end (a trailer or a free preview of a paid video), or covers under a
// quarter of a long video (a compilation, another cut). A script ending a
// little before its video is normal: the last action is not the last frame.
function _lengthMismatch(video, script) {
  const v = Number(video) || 0, s = Number(script) || 0;
  if (!v || !s) return false;
  if (s - v > Math.max(5, 0.1 * v)) return true;
  return v - s > 120 && s < v / 4;
}

// Pure: script lengths grouped — lengths within max(10 s, 5 %) of each
// other are one. Two groups under one video means some of the scripts
// belong to another cut (a "Full" version next to the "Free" one).
function _durationClusters(durs) {
  const sorted = (durs || []).map(Number).filter((d) => d > 0).sort((a, b) => a - b);
  const out = [];
  for (const d of sorted) {
    const last = out[out.length - 1];
    if (last && d - last.max <= Math.max(10, 0.05 * d)) { last.max = d; last.n += 1; }
    else out.push({ dur: d, max: d, n: 1 });
  }
  return out.map((c) => ({ dur: c.dur, n: c.n }));
}

// The pack (folder/list) row a pack file belongs to is ticked.
function _packRowTicked(panel, cb) {
  const row = panel.querySelector(`.funpairdl-item[data-key="${cb.dataset.probeKey}"]`);
  const rc = row && row.querySelector('input[type="checkbox"][name]');
  return !!(rc && rc.checked);
}

// Pure: "dead" (unusable), "gone" (every video gone/paid and the setting
// deletes such posts), "done" (library has it all), "ask", "auto".
function _batchTier(decisions, flags) {
  if (flags.dead) return "dead";
  if (flags.gone && flags.goneAction !== "keep") return "gone";
  if (flags.nothingSelected) return flags.libraryHasWork ? "done" : "ask";
  return decisions.length ? "ask" : "auto";
}

function _batchScheduleAssess(card) {
  if (card._assessTimer) clearTimeout(card._assessTimer);
  card._assessTimer = setTimeout(() => _batchAssess(card), 250);
}

function _batchAssess(card) {
  const panel = card._panel;
  const parsed = card._parsed;
  if (!panel || !parsed || !panel.parentNode) return;
  if (card.classList.contains("funpairdl-batch-card-sent")) return;
  const overlay = card.closest("#funpairdl-batch-overlay");
  const statusEl = card.querySelector(".funpairdl-batch-card-status");
  const summaryEl = card.querySelector(".funpairdl-batch-card-summary");
  const prefs = _currentPrefs(overlay && overlay._prefs);

  const rows = _videoRowsForPlan(panel, parsed);
  const roles = (panel._videoPlan && panel._videoPlan.roles) || {};
  const decided = panel._encodeDecisions || {};
  const nameOf = (u) => { const r = rows.find((x) => x.v.url === u); return r ? (r.v.probedFilename || r.v.label || u) : u; };
  const ambiguous = ((panel._videoPlan && panel._videoPlan.ambiguous) || [])
    .filter((a) => !decided[a.url]).map((a) => ({ url: a.url, name: nameOf(a.url), tag: a.tag }));
  // A planned pack video counts only while its pack row is ticked too.
  const ticked = (r) => {
    const cb = _candidateCb(r);
    return !!(cb && cb.checked && (!r.bundleCb || _packRowTicked(panel, r.bundleCb)));
  };
  const checkedVideos = rows.filter(ticked).length;
  const planned = new Set(rows.filter((r) => r.bundleCb).map((r) => r.bundleCb));
  const bundleCbs = [...panel.querySelectorAll(".funpairdl-bundle-cb:checked")].filter((cb) => _packRowTicked(panel, cb));
  const bundleChecked = bundleCbs.filter((cb) => !/\.funscript$/i.test(cb.dataset.fileName || "") && !planned.has(cb)).length;
  const bundleScripts = bundleCbs.filter((cb) => /\.funscript$/i.test(cb.dataset.fileName || "")).length;
  const isDead = ({ v }) => roles[v.url] === "dead" || !!v.probeFailed;
  const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch (e) { return ""; } };
  const deadReasons = [...new Set(rows.filter(isDead).map(({ v }) => `${hostOf(v.url)} ${_deadReason(v.probeError)}`))].join("、");
  // Every video link is gone (404, deleted) or paid-only: nothing to wait
  // for. A site the downloader can't open yet, or a probe that just failed,
  // is not "gone" — that post still asks.
  const goneKinds = rows.filter(isDead).map(({ v }) => _deadKind(v.probeError));
  const gone = rows.length > 0 && rows.every(isDead) && !panel._mergeInto
    && goneKinds.every((k) => k === "gone" || k === "paid");
  const sectionMerges = Object.keys(panel._sectionMerge || {}).length;
  // Main's scripts whose lengths disagree, when they all go to one work (a
  // split where the other works are script-less still has one).
  const wp = panel._workPlanLast;
  const scriptWorks = panel._workPlanSplit && wp && Array.isArray(wp.groups)
    ? wp.groups.filter((g) => (g.scripts || []).length > 0).length : 1;
  let scriptLens = [];
  let videoDuration = 0;
  let mainScriptDur = 0;
  if (parsed.mode === "single" && scriptWorks <= 1) {
    const durs = [];
    panel.querySelectorAll('.funpairdl-group-body[data-group="Main"] .funpairdl-item[data-kind="script"]').forEach((row) => {
      const cb = row.querySelector('input[type="checkbox"][name]');
      if (!cb || !cb.checked) return;
      const s = _scriptForKey(parsed, row.dataset.key);
      if (s && detectAxis(s.filename || "") === "main" && s.probedDuration) durs.push(Number(s.probedDuration));
    });
    const cl = _durationClusters(durs);
    if (cl.length >= 2) scriptLens = cl;
    if (cl.length === 1) mainScriptDur = cl[0].dur;
    const chosen = rows.find((r) => ticked(r) && _planDuration(panel, parsed, r.v.url, r.v.probedDuration));
    videoDuration = chosen ? Number(_planDuration(panel, parsed, chosen.v.url, chosen.v.probedDuration)) : 0;
  }
  const checkedScripts = panel.querySelectorAll('.funpairdl-item[data-kind="script"] input[type="checkbox"][name]:checked').length + bundleScripts;
  const st = {
    ambiguous,
    checkedScripts,
    workPlanSplit: !!panel._workPlanSplit,
    workBasis: _weakestBasis(Object.values(panel._workScriptBasis || {})),
    bundleBasis: [...panel.querySelectorAll(".funpairdl-bundle-group[data-basis]")].map((el) => el.dataset.basis),
    hasVideos: rows.length > 0,
    checkedVideos: checkedVideos + bundleChecked,
    mergeInto: panel._mergeInto || (sectionMerges ? "sections" : ""),
    probeFailedAll: rows.length > 0 && rows.every(isDead),
    deadReasons,
    gone, goneAction: prefs.dead_video_action || "delete",
    otherLive: rows.filter((r) => !isDead(r) && !ticked(r)).length,
    scriptLens, videoDuration, mainScriptDur,
    otherAuthorCommentScripts: parsed.mode === "collection" && prefs.collect_other_authors !== false
      ? (parsed.commentScripts || []).length : 0,
    libraryViaFolder: (panel._lookup && panel._lookup.via_folder && panel._lookup.work)
      ? panel._lookup.work.base || "" : "",
  };
  const decisions = _batchDecisions(st);
  // "Selected" means a file will go: a plain row ticked, or a pack file
  // ticked in a ticked pack row — a pack row whose files are all unticked
  // sends nothing.
  const anyChecked = [...panel.querySelectorAll('.funpairdl-item input[type="checkbox"][name]:checked')]
    .some((cb) => {
      const row = cb.closest(".funpairdl-item");
      const key = row ? row.dataset.key : "";
      return !key || !panel.querySelector(`.funpairdl-bundle-cb[data-probe-key="${key}"]`);
    }) || bundleCbs.length > 0;
  const lk = panel._lookup;
  const libraryHasWork = parsed.mode === "collection"
    ? sectionMerges > 0
    : !!(lk && lk.work && lk.work.video && lk.same_content === true && !lk.via_folder);
  const tier = panel._probesSettled && !_probesPending(panel)
    ? _batchTier(decisions, { nothingSelected: !anyChecked, libraryHasWork,
                              gone, goneAction: st.goneAction })
    : "pending";
  card.dataset.tier = tier;

  // Header: a one-line summary of what will be sent.
  const variants = rows.filter((r) => roles[r.v.url] === "variant" && ticked(r)).length;
  const alternates = rows.reduce((n, r) => n + ((ticked(r) && panel._alternates && panel._alternates[r.v.url]) ? panel._alternates[r.v.url].length : 0), 0);
  const parts = [];
  if (panel._mergeInto) parts.push("影片已在庫，併入既有作品");
  else if (gone) parts.push(`影片${goneKinds.every((k) => k === "paid") ? "需付費" : "已失效"}（${deadReasons}）`);
  else parts.push(`${st.checkedVideos} 影片`);
  parts.push(`${checkedScripts} 腳本`);
  if (sectionMerges) parts.push(`${sectionMerges} 作品已在庫`);
  if (variants) parts.push(`變體 ${variants}`);
  if (alternates) parts.push(`備援 ${alternates}`);
  if ((panel._skippedIdentical || []).length) parts.push(`略過相同 ${panel._skippedIdentical.length}`);
  if (summaryEl) summaryEl.textContent = parts.join(" · ");
  const tierText = { pending: "判斷中…", auto: gone ? "✔ 只送腳本（影片已失效）" : "✔ 可直接送出",
    ask: `需要決定 (${decisions.length})`, done: "已在庫，無新內容", dead: "",
    gone: "✗ 影片已失效：刪除（送出時關閉分頁）" }[tier] || "";
  if (statusEl && !card.classList.contains("funpairdl-batch-card-sent")) statusEl.textContent = tierText;

  // Open questions banner at the top of the body.
  const body = panel.querySelector(".funpairdl-panel-body") || panel;
  let banner = body.querySelector(":scope > .funpairdl-batch-ask");
  if (tier === "ask" && decisions.length) {
    if (!banner) { banner = document.createElement("div"); banner.className = "funpairdl-batch-ask"; body.prepend(banner); }
    banner.innerHTML = `<b>需要你決定：</b><ul>${decisions.map((d) => `<li>${escapeAttr(d.text)}</li>`).join("")}</ul>`;
  } else if (banner) {
    banner.remove();
  }

  // Settled cards fold to their summary; questions stay open.
  if (tier !== "pending" && !card._userExpanded) {
    const collapse = tier === "auto" || tier === "done" || tier === "gone";
    card.classList.toggle("funpairdl-batch-card-collapsed", collapse);
    const t = card.querySelector(".funpairdl-batch-card-toggle");
    if (t) t.textContent = collapse ? "展開" : "收合";
  }
  if ((tier === "done" || tier === "gone") && !card._doneApplied) {
    card._doneApplied = true;
    const cb = card.querySelector(".funpairdl-batch-card-cb");
    if (cb) cb.checked = false;
  }
  if (overlay) _batchRefreshSummary(overlay);
}

// Posts whose every video is gone, under the "delete" setting: their cards
// leave the overlay and their tabs close (never the one showing the overlay).
function _batchDeleteGone(overlay) {
  const gone = (overlay._cards || []).filter((c) => c.dataset.tier === "gone");
  if (!gone.length) return 0;
  _sendMsg("close-topic-tabs", { urls: gone.map((c) => c._url) }).catch(() => {});
  overlay._cards = overlay._cards.filter((c) => !gone.includes(c));
  for (const c of gone) c.remove();
  overlay._deleted = (overlay._deleted || 0) + gone.length;
  _batchRefreshSummary(overlay);
  return gone.length;
}

function _batchRefreshSummary(overlay) {
  const cards = overlay._cards || [];
  const count = (t) => cards.filter((c) => c.dataset.tier === t).length;
  const auto = cards.filter((c) => c.dataset.tier === "auto" && !c.classList.contains("funpairdl-batch-card-sent")
    && (c.querySelector(".funpairdl-batch-card-cb") || {}).checked).length;
  const sent = cards.filter((c) => c.classList.contains("funpairdl-batch-card-sent")).length;
  const el = overlay.querySelector(".funpairdl-batch-summary");
  if (el) {
    const bits = [
      `<span class="funpairdl-batch-tier" style="color:#2e9e6a">可直接送出 ${count("auto")}</span>`,
      `<span class="funpairdl-batch-tier" style="color:#c2842a">需要決定 ${count("ask")}</span>`,
      `<span>已在庫 ${count("done")}</span>`,
      `<span>無法讀取 ${count("dead")}</span>`,
    ];
    if (count("gone")) bits.push(`<span class="funpairdl-batch-tier" style="color:#c25454">影片已失效 ${count("gone")}（送出時刪除）</span>`);
    if (overlay._deleted) bits.push(`<span>已刪除 ${overlay._deleted} 帖</span>`);
    if (count("pending")) bits.push(`<span>判斷中 ${count("pending")}</span>`);
    if (sent) bits.push(`<span class="funpairdl-batch-tier" style="color:#2e9e6a">✓ 已送出 ${sent} 帖</span>`);
    el.innerHTML = bits.join(" · ");
  }
  // After a send: one line that says what happened, and stays.
  let done = overlay.querySelector(".funpairdl-batch-sent-banner");
  if (overlay._lastSend) {
    if (!done) {
      done = document.createElement("div");
      done.className = "funpairdl-batch-sent-banner";
      overlay.querySelector(".funpairdl-batch-header").after(done);
    }
    const { sent: n, failed: f } = overlay._lastSend;
    const pending = cards.filter((c) => c.dataset.tier === "ask" || c.dataset.tier === "auto").length;
    done.innerHTML = `✓ <b>${sent} 帖已送進佇列</b>（${n} 組${f ? `，${f} 組失敗` : ""}）。` +
      `下載進度在 Downloads 分頁；勾了「完成後關分頁」的帖子會在下載完成後自動關閉。` +
      (pending ? `還有 ${pending} 帖沒送。` : "");
  } else if (done) {
    done.remove();
  }
  const btn = overlay.querySelector(".funpairdl-batch-send-auto");
  if (btn && !btn._busy) {
    const gone = cards.filter((c) => c.dataset.tier === "gone").length;
    btn.disabled = auto === 0 && gone === 0;
    btn.textContent = `送出可直接送出的 ${auto} 帖` + (gone ? `，刪除失效的 ${gone} 帖` : "");
  }
  // One notice for everything left out because the library already has it.
  const skipped = [];
  for (const c of cards) {
    for (const name of ((c._panel && c._panel._skippedIdentical) || [])) {
      skipped.push({ topic: (c._parsed && c._parsed.title) || c._url, name });
    }
  }
  const box = overlay.querySelector(".funpairdl-batch-skipped");
  if (box) {
    if (skipped.length === 0) { box.hidden = true; box.innerHTML = ""; }
    else {
      box.hidden = false;
      box.innerHTML = `<b>已略過 ${skipped.length} 個媒體庫裡已有、內容相同的檔案</b>（要重抓就到該帖展開勾回）<ul>` +
        skipped.map((x) => `<li>${escapeAttr(x.topic)}：${escapeAttr(x.name)}</li>`).join("") + `</ul>`;
    }
  }
}

// ─── Batch overlay (Qt "⬇All") ───
// Full-page overlay rendered in the CURRENT EroScripts tab, one card per
// topic; each card embeds the REAL panel body — probing with file sizes,
// bundle expansion, group dropdowns, drag-to-group, select-all — built from
// the topic's JSON via _parseTopicRemote, so feature parity with the sidebar
// panel without loading any tab. Background tabs render with a 0×0 viewport
// (Discourse virtualizes the post stream to zero posts) and mass tab loads
// trip the forum's 429 rate limit — that's why nothing here ever drives the
// target tabs themselves.

function _topicIdFromUrl(url) {
  const m = String(url || "").match(/\/t\/[^/]+\/(\d+)/);
  return m ? m[1] : null;
}

// Rebuild the minimal post-stream structure the parser reads (.topic-post /
// .cooked / .names .username a / data-post-number) from a topic's JSON.
// Detached — never appended to the live page.
function _buildTopicRootFromJson(data) {
  const root = document.createElement("div");
  for (const p of ((data.post_stream && data.post_stream.posts) || [])) {
    const post = document.createElement("article");
    post.className = "topic-post";
    post.dataset.postNumber = String(p.post_number || "");
    const names = document.createElement("div");
    names.className = "names";
    const uname = document.createElement("span");
    uname.className = "username";
    const a = document.createElement("a");
    a.textContent = p.username || "";
    uname.appendChild(a);
    names.appendChild(uname);
    post.appendChild(names);
    const cooked = document.createElement("div");
    cooked.className = "cooked";
    cooked.innerHTML = p.cooked || "";
    post.appendChild(cooked);
    root.appendChild(post);
  }
  return root;
}

// Fetch a whole topic (behind the forum gate) and run the standard parser
// over a detached rebuild of its posts. Returns { parsed } or { error }.
// opts.onStatus(text) hears about waits and the read's progress.
async function _parseTopicRemote(url, opts = {}) {
  if (!_funpairdlHostAllowed()) return { error: "not_eroscripts" };
  const tid = _topicIdFromUrl(url);
  if (!tid) return { error: "not_topic" };
  const say = (t) => { if (opts.onStatus) { try { opts.onStatus(t); } catch (e) {} } };
  const onWait = (ms, why) => say(why === "rate_limited"
    ? `論壇要求放慢，等 ${Math.ceil(ms / 1000)} 秒…` : `排隊讀取論壇…`);
  let data = null;
  try {
    const resp = await forumFetch(`/t/${tid}.json`, { onWait });
    if (resp.ok) data = await resp.json();
    else if (resp.status === 403 || resp.status === 404) return { error: "no_access" };
    else if (resp.status === 429) return { error: "rate_limited" };
  } catch (e) { data = null; }
  if (!data || !data.post_stream) return { error: "fetch_failed" };
  await _readRemainingPosts(tid, data, {
    onWait,
    onProgress: (have, total) => say(`讀取回覆 ${have}/${total}…`),
  });
  say("解析中…");
  const root = _buildTopicRootFromJson(data);
  const map = _mapFromPosts(data.post_stream.posts, {});
  const parsed = parseAllPosts(root, (data.title || "").trim(), map);
  if (!parsed) return { error: "no_links" };
  const { totalV, totalS } = _parsedTotals(parsed);
  if (totalV === 0 && totalS === 0) return { error: "no_links" };
  parsed.sourceUrl = url;   // the topic this came from (topic-list badges)
  return { parsed };
}

const _BATCH_OVERLAY_CSS = `
#funpairdl-batch-overlay {
  position: fixed; inset: 0; z-index: 999999;
  background: rgba(0, 0, 0, 0.55);
  overflow-y: auto; padding: 24px 0;
}
.funpairdl-batch-box {
  max-width: 880px; margin: 0 auto; background: #1a1a2e; color: #e0e0e0;
  border-radius: 10px; border: 1px solid #333;
  box-shadow: 0 8px 40px rgba(0, 0, 0, 0.6);
  font-family: -apple-system, "Segoe UI", sans-serif;
}
.funpairdl-batch-header {
  position: sticky; top: 0; z-index: 5;
  display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
  padding: 12px 16px; background: #16213e; border-bottom: 1px solid #333;
  border-radius: 10px 10px 0 0;
}
.funpairdl-batch-title { font-weight: 700; font-size: 15px; margin-right: auto; }
.funpairdl-batch-send-all { width: auto !important; padding: 8px 14px !important; }
.funpairdl-batch-cards { padding: 10px 14px 18px; }
.funpairdl-batch-card {
  border: 1px solid #333; border-radius: 8px; margin-top: 10px; background: #101728;
}
.funpairdl-batch-card-header {
  display: flex; align-items: center; gap: 10px; padding: 10px 12px;
  font-weight: 600; font-size: 14px; flex-wrap: wrap;
}
.funpairdl-batch-card-cb { width: 16px; height: 16px; accent-color: #4a90d9; flex-shrink: 0; }
.funpairdl-batch-card-title { flex: 1 1 240px; min-width: 240px; overflow-wrap: anywhere; }
.funpairdl-batch-card-status { color: #9aa5b1; font-size: 12px; font-weight: 400; flex-shrink: 0; }
.funpairdl-batch-card-sent { opacity: 0.8; border-color: #2e9e6a !important; background: #0f1f18; }
.funpairdl-batch-card-sent .funpairdl-batch-card-status { color: #4fd18b; font-weight: 700; font-size: 13px; }
.funpairdl-batch-sent-banner {
  margin: 10px 14px 0; padding: 8px 12px; border-radius: 6px;
  background: rgba(46, 158, 106, 0.18); border: 1px solid #2e9e6a; color: #d4f5e3; font-size: 13px;
}
#funpairdl-batch-overlay select, #funpairdl-batch-overlay select:focus,
#funpairdl-batch-overlay select:focus-visible, #funpairdl-batch-overlay button:focus,
#funpairdl-batch-overlay button:focus-visible, #funpairdl-batch-overlay input:focus-visible {
  outline: none !important; box-shadow: none !important; transition: none !important; animation: none !important;
}
#funpairdl-batch-overlay .funpairdl-resolution-select { flex: 0 1 auto; width: auto; max-width: 260px; }
.funpairdl-batch-card-dead { opacity: 0.5; }
.funpairdl-batch-card-body { padding: 0 10px 10px; }
.funpairdl-batch-panel .funpairdl-panel-body {
  max-height: none; overflow: visible; padding: 0;
}
.funpairdl-batch-card-actions { padding: 8px 2px 2px; }
.funpairdl-batch-card-actions .funpairdl-send-btn {
  width: auto; padding: 7px 12px; font-size: 13px;
}
.funpairdl-batch-close-after {
  display: flex; align-items: center; gap: 4px; flex-shrink: 0;
  font-size: 12px; font-weight: 400; color: #9aa5b1; cursor: pointer;
}
.funpairdl-batch-close-after input { accent-color: #4a90d9; width: 14px; height: 14px; }
.funpairdl-batch-summary {
  flex-basis: 100%; font-size: 12px; color: #b8c4d6;
  display: flex; gap: 10px; align-items: center; flex-wrap: wrap;
}
.funpairdl-batch-tier { font-weight: 700; }
.funpairdl-batch-send-auto { width: auto !important; padding: 8px 14px !important; }
.funpairdl-batch-send-auto:disabled { opacity: 0.5; }
.funpairdl-batch-skipped {
  margin: 10px 14px 0; font-size: 12px; color: #9aa5b1;
  border: 1px dashed #3a4a6a; border-radius: 6px; padding: 6px 10px;
}
.funpairdl-batch-skipped ul { margin: 4px 0 0 16px; padding: 0; }
.funpairdl-batch-card[data-tier="ask"] { border-color: #c2842a; }
.funpairdl-batch-card[data-tier="auto"] { border-color: #2e9e6a88; }
.funpairdl-batch-card[data-tier="done"] { opacity: 0.6; }
.funpairdl-batch-card-collapsed .funpairdl-batch-card-body { display: none; }
.funpairdl-batch-card-summary {
  font-size: 12px; color: #9aa5b1; font-weight: 400; flex-basis: 100%; padding-left: 26px;
}
.funpairdl-batch-card-summary:empty { display: none; }
.funpairdl-batch-card-toggle {
  font-size: 11px; padding: 2px 8px; border-radius: 4px; border: 1px solid #445;
  background: #1c2540; color: #cbd5e1; cursor: pointer; flex-shrink: 0;
}
.funpairdl-batch-ask {
  margin: 0 0 8px; padding: 8px 10px; border-left: 3px solid #c2842a;
  background: rgba(194, 132, 42, 0.12); font-size: 12px; color: #f1e4c9; border-radius: 4px;
}
.funpairdl-batch-ask ul { margin: 4px 0 0 16px; padding: 0; }
`;

// ─── Per-topic selection persistence (localStorage, survives restarts) ───
// Saves each card's checkbox states (items, bundle files, sections), the
// include toggle, and the close-after-download toggle, keyed by topic id.
// Restored when the overlay is reopened so half-finished curation isn't lost.

const _BATCH_SEL_PREFIX = "fpdl_batch_sel2_";  // v2: saved states pre-date the decisions
const _BATCH_SEL_TTL_MS = 30 * 24 * 3600 * 1000;

function _batchSelKey(url) {
  const tid = _topicIdFromUrl(url);
  return tid ? _BATCH_SEL_PREFIX + tid : null;
}

// The work labels the user set. A label still equal to the plan's own
// seed is the plan's and is recomputed on reopen — saved, it came back as
// the user's and pinned a stale guess (a script left in the wrong work).
function _userLabels(panel) {
  if (!panel) return {};
  const seeded = panel._workPlanSeeded || {};
  const packSeeded = panel._packSeeded || {};
  const out = {};
  for (const [u, lb] of Object.entries(panel._bundlePlan || {})) {
    if (seeded[u] !== lb && packSeeded[u] !== lb) out[u] = lb;
  }
  return out;
}

function _batchSaveCardState(card) {
  const key = _batchSelKey(card._url);
  if (!key) return;
  try {
    const includeCb = card.querySelector(".funpairdl-batch-card-cb");
    const closeCb = card.querySelector(".funpairdl-batch-close-cb");
    const state = {
      ts: Date.now(),
      include: includeCb ? !!includeCb.checked : true,
      closeAfter: closeCb ? !!closeCb.checked : true,
      items: {},
      bundles: {},
      // Collection rows dragged into another section (row key → section id)
      // and the user-created groups they may have been dragged into.
      moves: { ...((card._parsed && card._parsed.sectionOverride) || {}) },
      extraSections: ((card._parsed && card._parsed.extraSections) || [])
        .map((x) => ({ id: x.id, name: x.name || "" })),
      // Bundle sub-group / work-group arrangement (url → label) and any
      // empty work groups the user created.
      bundlePlan: _userLabels(card._panel),
      workGroupsExtra: [...((card._panel && card._panel._workGroupsExtra) || [])],
      // Re-encode-or-variant answers (url → choice).
      encodeDecisions: { ...((card._panel && card._panel._encodeDecisions) || {}) },
      // Links the user pasted into the card (replayed before the ticks).
      pasted: [...((card._panel && card._panel._pasted) || [])],
    };
    if (card._panel) {
      // Only rows the user (un)ticked are saved: what the plan decided is
      // recomputed on reopen, so a stale decision never pins a row.
      card._panel.querySelectorAll('.funpairdl-item input[type="checkbox"][name]').forEach((cb) => {
        const row = cb.closest(".funpairdl-item");
        if (!row || !row.dataset.touched) return;
        if (/^(video|script|sv-\d+|ss-\d+|cv|cs)$/.test(cb.name)) {
          state.items[`${cb.name}-${cb.value}`] = cb.checked;
        }
      });
      card._panel.querySelectorAll(".funpairdl-section-cb").forEach((cb) => {
        state.items[`sec-${cb.dataset.section}`] = cb.checked;
      });
      card._panel.querySelectorAll(".funpairdl-bundle-cb").forEach((cb) => {
        if (cb.dataset.fileUrl) state.bundles[cb.dataset.fileUrl] = cb.checked;
      });
    }
    localStorage.setItem(key, JSON.stringify(state));
  } catch (e) {}
}

function _batchLoadCardState(url) {
  const key = _batchSelKey(url);
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const st = JSON.parse(raw);
    if (!st || Date.now() - (st.ts || 0) > _BATCH_SEL_TTL_MS) {
      localStorage.removeItem(key);
      return null;
    }
    return st;
  } catch (e) { return null; }
}

// Idempotent: applies whatever checkboxes exist right now. Called again on a
// short interval because bundle dropdowns appear asynchronously after probes
// — stops as soon as the user touches the card (card._dirty).
function _batchApplyCardState(card, st) {
  if (!card._panel || !st) return;
  const items = st.items || {};
  const bundles = st.bundles || {};
  if (st.encodeDecisions && Object.keys(st.encodeDecisions).length > 0) {
    card._panel._encodeDecisions = { ...(card._panel._encodeDecisions || {}), ...st.encodeDecisions };
  }
  // Replay drag moves first (no-op for rows already in place) so the
  // checkbox states below land on rows in their final sections.
  if (card._parsed && card._parsed.mode === "collection") {
    for (const x of (st.extraSections || [])) {
      if (x && x.id) _addCollectionSection(card._panel, card._parsed, x.name || "", x.id, false);
    }
    for (const [key, target] of Object.entries(st.moves || {})) {
      const row = card._panel.querySelector(`.funpairdl-item[data-key="${key}"]`);
      if (row) _moveItemToSection(card._panel, card._parsed, row, target);
    }
  }
  card._panel.querySelectorAll('.funpairdl-item input[type="checkbox"][name]').forEach((cb) => {
    const k = `${cb.name}-${cb.value}`;
    if (k in items) {
      cb.checked = items[k];
      // A saved choice is the user's: the video plan must not override it.
      const row = cb.closest(".funpairdl-item");
      if (row) row.dataset.touched = "1";
    }
  });
  card._panel.querySelectorAll(".funpairdl-section-cb").forEach((cb) => {
    const k = `sec-${cb.dataset.section}`;
    if (k in items) cb.checked = items[k];
  });
  card._panel.querySelectorAll(".funpairdl-bundle-cb").forEach((cb) => {
    const u = cb.dataset.fileUrl;
    if (u && u in bundles) cb.checked = bundles[u];
  });
  // Bundle sub-groups: seed the plan so a dropdown rendered later honours
  // it, and re-lay-out dropdowns that already exist.
  if (st.bundlePlan && Object.keys(st.bundlePlan).length > 0) {
    card._panel._bundlePlan = Object.assign(card._panel._bundlePlan || {}, st.bundlePlan);
    card._panel.querySelectorAll(".funpairdl-bundle-files").forEach((dd) => {
      _applyBundlePlanToDom(dd, card._panel._bundlePlan);
    });
  }
  if (Array.isArray(st.workGroupsExtra) && st.workGroupsExtra.length > 0) {
    card._panel._workGroupsExtra = [...st.workGroupsExtra];
  }
  if (card._parsed && card._parsed.mode === "single" &&
      ((st.bundlePlan && Object.keys(st.bundlePlan).length > 0) || (st.workGroupsExtra || []).length > 0)) {
    _scheduleWorkPlan(card._panel, card._parsed);
  }
}

function _batchPruneSavedStates() {
  try {
    const dead = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(_BATCH_SEL_PREFIX)) continue;
      try {
        const st = JSON.parse(localStorage.getItem(k) || "null");
        if (!st || Date.now() - (st.ts || 0) > _BATCH_SEL_TTL_MS) dead.push(k);
      } catch (e) { dead.push(k); }
    }
    dead.forEach((k) => localStorage.removeItem(k));
  } catch (e) {}
}

function _batchInjectStyles() {
  if (document.getElementById("funpairdl-batch-style")) return;
  const style = document.createElement("style");
  style.id = "funpairdl-batch-style";
  style.textContent = _BATCH_OVERLAY_CSS;
  document.head.appendChild(style);
}

// Card panel: the sidebar panel's BODY (same builders, same classes → same
// content.css styling) without the fixed-position #funpairdl-panel shell.
// The per-card #funpairdl-send button lets handleSend() run unchanged and
// doubles as the card's live progress display.
function _batchBuildCardPanel(parsed) {
  const panel = document.createElement("div");
  panel.className = "funpairdl-batch-panel";
  panel.dataset.mode = parsed.mode;
  const bodyHtml = parsed.mode === "collection"
    ? buildCollectionPanelHTML(parsed)
    : buildSinglePanelHTML(parsed);
  panel.innerHTML = `
    <div class="funpairdl-panel-body">${bodyHtml}</div>
    <div class="funpairdl-batch-card-actions">
      <button id="funpairdl-send" class="funpairdl-send-btn" type="button">送出這一帖</button>
    </div>`;
  return panel;
}

const _BATCH_ERROR_TEXT = {
  no_links: "無可下載項目",
  fetch_failed: "讀取失敗",
  rate_limited: "論壇限流，稍後重開再試",
  no_access: "無權限或已刪除",
  not_topic: "非帖子",
  not_eroscripts: "非 EroScripts",
};

async function _batchBuildCard(card, url) {
  const statusEl = card.querySelector(".funpairdl-batch-card-status");
  const bodyWrap = card.querySelector(".funpairdl-batch-card-body");
  const ready = await _parseTopicRemote(url, { onStatus: (t) => { statusEl.textContent = t; } });
  if (ready.error) {
    statusEl.textContent = _BATCH_ERROR_TEXT[ready.error] || ready.error;
    card.classList.add("funpairdl-batch-card-dead");
    const cb = card.querySelector(".funpairdl-batch-card-cb");
    if (cb) { cb.checked = false; cb.disabled = true; }
    bodyWrap.textContent = "";
    return;
  }
  const parsed = ready.parsed;
  card._parsed = parsed;
  if (parsed.title) {
    card.querySelector(".funpairdl-batch-card-title").textContent = parsed.title;
  }
  const panel = _batchBuildCardPanel(parsed);
  card._panel = panel;
  bodyWrap.textContent = "";
  bodyWrap.appendChild(panel);
  statusEl.textContent = "";
  if (parsed.mode === "single") {
    populateSingleItems(panel, parsed);
    _setupSingleSelectAll(panel);
    _enableDragToGroup(panel, parsed);
    _scheduleWorkPlan(panel, parsed);
  } else {
    setupCollectionEvents(panel, parsed);
    _enableDragToSection(panel, parsed);
  }
  _enableDragSelect(panel);
  setupProbing(panel, parsed);
  _wirePanelExtras(panel, parsed);
  panel.querySelector("#funpairdl-send")
    .addEventListener("click", () => _batchSendCard(card));
  // Tiering: re-assess whenever the plan, the lookup or the user changes
  // something.
  card.dataset.tier = "pending";
  for (const ev of ["fpdl-settled", "fpdl-plan-applied", "fpdl-lookup", "fpdl-decided"]) {
    panel.addEventListener(ev, () => _batchScheduleAssess(card));
  }
  card.addEventListener("change", () => _batchScheduleAssess(card));

  // Restore the last saved selection for this topic, then keep re-applying
  // briefly (bundle checkboxes appear asynchronously after probes) until the
  // user touches the card. Any change after that autosaves, debounced.
  const saved = _batchLoadCardState(url);
  if (saved) {
    const includeCb = card.querySelector(".funpairdl-batch-card-cb");
    const closeCb = card.querySelector(".funpairdl-batch-close-cb");
    if (includeCb && typeof saved.include === "boolean") includeCb.checked = saved.include;
    if (closeCb && typeof saved.closeAfter === "boolean") closeCb.checked = saved.closeAfter;
    _batchApplyCardState(card, saved);
    for (const pl of saved.pasted || []) {
      if (pl && pl.url) _addPastedLink(panel, parsed, pl.url, pl.target);
    }
    const restoreTimer = setInterval(() => {
      if (card._dirty || !card._panel || !card._panel.parentNode) {
        clearInterval(restoreTimer);
        return;
      }
      _batchApplyCardState(card, saved);
    }, 1500);
    setTimeout(() => clearInterval(restoreTimer), 20_000);
  }
  card.addEventListener("change", () => {
    card._dirty = true;
    if (card._saveTimer) clearTimeout(card._saveTimer);
    card._saveTimer = setTimeout(() => _batchSaveCardState(card), 400);
  });
}

async function _batchSendCard(card) {
  // handleSend removes the panel ~1.5 s after a full success (the card body
  // collapses, marking it done) — the header keeps the final status.
  if (card._sending) return { sent: 0, failed: 0 };
  if (!card._panel || !card._panel.parentNode) {
    return card._lastResult || { sent: 0, failed: 0 };
  }
  card._sending = true;
  const statusEl = card.querySelector(".funpairdl-batch-card-status");
  try {
    _batchSaveCardState(card);  // snapshot the final selection
    const res = (await handleSend(card._panel, card._parsed)) || {};
    card._lastResult = res;
    if ((res.sent || 0) > 0 && !(res.failed || 0)) {
      statusEl.textContent = `✓ 已送出 ${res.sent} 組`;
      card.classList.add("funpairdl-batch-card-sent");
      card.classList.add("funpairdl-batch-card-collapsed");
      card.dataset.tier = "sent";
      const cb = card.querySelector(".funpairdl-batch-card-cb");
      if (cb) cb.checked = false;
      const t = card.querySelector(".funpairdl-batch-card-toggle");
      if (t) t.textContent = "展開";
      // Auto-close: hand the created pair ids to the app; it closes this
      // topic's tab(s) once every pair finishes downloading.
      const closeCb = card.querySelector(".funpairdl-batch-close-cb");
      if (closeCb && closeCb.checked && (res.pairIds || []).length > 0) {
        _sendMsg("register-autoclose", {
          url: card._url, pair_ids: res.pairIds,
        });
        statusEl.textContent += "(下載完自動關分頁)";
      }
    } else if (res.error === "nothing_selected") {
      statusEl.textContent = "未勾選任何項目";
    } else if (res.error === "server_offline") {
      statusEl.textContent = "✗ 後端離線";
    } else if (res.failed) {
      statusEl.textContent = `${res.sent || 0} 組送出,${res.failed} 組失敗`;
    } else if (res.error) {
      statusEl.textContent = `✗ ${res.error}`;
    }
    return res;
  } finally {
    card._sending = false;
  }
}

window.funpairdlBatchOpen = function (urls) {
  if (!_funpairdlHostAllowed()) return "not_eroscripts";
  _batchInjectStyles();
  _batchPruneSavedStates();
  const old = document.getElementById("funpairdl-batch-overlay");
  if (old) old.remove();
  // The sidebar panel shares control ids (#funpairdl-resolution,
  // #funpairdl-auto-rename) — close it so the overlay's are the only ones.
  const sidebar = document.getElementById("funpairdl-panel");
  if (sidebar) sidebar.remove();

  const overlay = document.createElement("div");
  overlay.id = "funpairdl-batch-overlay";
  overlay.innerHTML = `
    <div class="funpairdl-batch-box">
      <div class="funpairdl-batch-header">
        <span class="funpairdl-batch-title">⬇ 批量下載(${(urls || []).length} 個帖子)</span>
        <div class="funpairdl-resolution-row" style="margin:0">
          <label class="funpairdl-resolution-label" title="影片挑選的畫質下限；yt-dlp 來源也依此選格式">Resolution</label>
          <select id="funpairdl-resolution" class="funpairdl-resolution-select">
            <option value="best">Best</option>
            <option value="2160">2160p (4K)</option>
            <option value="1080">1080p</option>
            <option value="720">720p</option>
            <option value="480">480p</option>
            <option value="360">360p</option>
          </select>
          <select id="funpairdl-pick-mode" class="funpairdl-resolution-select"
                  title="同一影片有多個來源時只下載一個，其餘做失敗備援">
            <option value="smallest">省空間（達下限的最小檔）</option>
            <option value="best_quality">最高畫質</option>
          </select>
          <label class="funpairdl-item" style="margin:0;padding:2px 6px" title="留言區／其他作者的腳本收成 (作者) 變體">
            <input type="checkbox" id="funpairdl-other-authors" checked>
            <span class="funpairdl-label">收其他作者腳本</span>
          </label>
          <label class="funpairdl-item" style="margin:0;padding:2px 6px">
            <input type="checkbox" id="funpairdl-auto-rename" checked>
            <span class="funpairdl-label">Auto Rename</span>
          </label>
        </div>
        <button class="funpairdl-batch-send-auto funpairdl-send-btn" type="button" disabled>送出可直接送出的帖子</button>
        <button class="funpairdl-batch-send-all funpairdl-send-btn" type="button">送出勾選的帖子</button>
        <button class="funpairdl-panel-close funpairdl-batch-close" type="button">✕</button>
        <div class="funpairdl-batch-summary">解析中…</div>
      </div>
      <div class="funpairdl-batch-skipped" hidden></div>
      <div class="funpairdl-batch-cards"></div>
    </div>`;
  document.body.appendChild(overlay);
  overlay.querySelector(".funpairdl-batch-close")
    .addEventListener("click", () => overlay.remove());
  // Header controls start from the settings; changing one re-plans every card.
  _loadSendPrefs(true).then((p) => {
    overlay._prefs = p;
    for (const c of overlay._cards || []) _batchScheduleAssess(c);
    const pick = overlay.querySelector("#funpairdl-pick-mode");
    const oa = overlay.querySelector("#funpairdl-other-authors");
    if (pick) pick.value = p.video_pick_mode || "smallest";
    if (oa) oa.checked = p.collect_other_authors !== false;
  });
  overlay.querySelector("#funpairdl-pick-mode").addEventListener("change", () => {
    for (const c of overlay._cards || []) {
      if (c._panel && c._parsed) { c._panel._videoPlanKey = null; _scheduleVideoPlan(c._panel, c._parsed); }
    }
  });
  overlay.querySelector("#funpairdl-other-authors").addEventListener("change", () => {
    _loadSendPrefs().then((p) => {
      for (const c of overlay._cards || []) {
        if (c._panel && c._parsed) { _applyAuthorPolicy(c._panel, c._parsed, _currentPrefs(p)); _batchScheduleAssess(c); }
      }
    });
  });

  const cardsEl = overlay.querySelector(".funpairdl-batch-cards");
  const cards = [];
  for (const url of (urls || [])) {
    const card = document.createElement("div");
    card.className = "funpairdl-batch-card";
    card.innerHTML = `
      <div class="funpairdl-batch-card-header">
        <input type="checkbox" class="funpairdl-batch-card-cb" checked>
        <span class="funpairdl-batch-card-title">${escapeAttr(url)}</span>
        <label class="funpairdl-batch-close-after"
               title="這一帖送出後,等它的下載全部完成,自動關閉對應的瀏覽器分頁">
          <input type="checkbox" class="funpairdl-batch-close-cb" checked>完成後關分頁
        </label>
        <span class="funpairdl-batch-card-status">解析中…</span>
        <button type="button" class="funpairdl-batch-card-toggle" title="展開／收合這一帖的細節">展開</button>
        <span class="funpairdl-batch-card-summary"></span>
      </div>
      <div class="funpairdl-batch-card-body"></div>`;
    card._url = url;
    card.querySelector(".funpairdl-batch-card-toggle").addEventListener("click", () => {
      card._userExpanded = card.classList.contains("funpairdl-batch-card-collapsed");
      card.classList.toggle("funpairdl-batch-card-collapsed");
      card.querySelector(".funpairdl-batch-card-toggle").textContent =
        card.classList.contains("funpairdl-batch-card-collapsed") ? "展開" : "收合";
    });
    cardsEl.appendChild(card);
    cards.push(card);
  }
  overlay._cards = cards;

  // Build cards sequentially — one JSON fetch each, gentle on the forum.
  (async () => {
    for (const card of cards) {
      if (!overlay.parentNode) return; // overlay closed — stop fetching
      try {
        await _batchBuildCard(card, card._url);
      } catch (e) {
        card.querySelector(".funpairdl-batch-card-status").textContent =
          "解析失敗: " + ((e && e.message) || e);
        card.dataset.tier = "dead";
      }
      _batchRefreshSummary(overlay);
    }
    overlay._allBuilt = true;
    _batchRefreshSummary(overlay);
  })();

  // Send only the cards the system settled by itself (tier "auto").
  const sendAutoBtn = overlay.querySelector(".funpairdl-batch-send-auto");
  sendAutoBtn.addEventListener("click", async () => {
    sendAutoBtn.disabled = true;
    let sent = 0;
    let failed = 0;
    try {
      for (const card of cards) {
        if (!overlay.parentNode) return;
        const cb = card.querySelector(".funpairdl-batch-card-cb");
        if (card.dataset.tier !== "auto" || !cb || !cb.checked || !card._panel || !card._panel.parentNode) continue;
        const res = await _batchSendCard(card);
        sent += res.sent || 0;
        failed += res.failed || 0;
      }
      overlay._lastSend = { sent, failed, at: Date.now() };
      const deleted = _batchDeleteGone(overlay);
      sendAutoBtn.textContent = `完成:${sent} 組已進佇列` + (failed ? `,${failed} 組失敗` : "")
        + (deleted ? `，刪除 ${deleted} 帖` : "");
    } finally {
      _batchRefreshSummary(overlay);
      setTimeout(() => _batchRefreshSummary(overlay), 6000);
    }
  });

  const sendAllBtn = overlay.querySelector(".funpairdl-batch-send-all");
  sendAllBtn.addEventListener("click", async () => {
    sendAllBtn.disabled = true;
    let sent = 0;
    let failed = 0;
    let done = 0;
    try {
      for (const card of cards) {
        if (!overlay.parentNode) return;
        const cb = card.querySelector(".funpairdl-batch-card-cb");
        if (!cb || !cb.checked || !card._panel || !card._panel.parentNode) continue;
        done += 1;
        sendAllBtn.textContent = `送出中… (${done})`;
        const res = await _batchSendCard(card);
        sent += res.sent || 0;
        failed += res.failed || 0;
      }
      sendAllBtn.textContent =
        `完成:${sent} 組已進佇列` + (failed ? `,${failed} 組失敗` : "");
      overlay._lastSend = { sent, failed, at: Date.now() };
      _batchRefreshSummary(overlay);
    } finally {
      setTimeout(() => {
        sendAllBtn.disabled = false;
        sendAllBtn.textContent = "送出勾選的帖子";
      }, 6000);
    }
  });

  return "opened";
};

// ─── Selection helpers (drag-paint + select all/none) ───

// Selectable item checkboxes (excludes auto-rename, Alt-inherit toggles, the
// master select-all itself, and section collapse arrows).
const _SELECTABLE_CB = 'input[name="video"], input[name="script"], ' +
  '.funpairdl-bundle-cb, .funpairdl-section-cb';

function _dragTargetCheckbox(el) {
  if (el && el.tagName === "INPUT" && el.type === "checkbox") {
    return el.matches(_SELECTABLE_CB) ? el : null;
  }
  // Clicking anywhere on an item / bundle-file row toggles its checkbox.
  const label = el && el.closest && el.closest("label.funpairdl-item, label.funpairdl-bundle-file");
  if (label && !label.classList.contains("funpairdl-select-all")) {
    const cb = label.querySelector('input[type="checkbox"]');
    return cb && cb.matches(_SELECTABLE_CB) ? cb : null;
  }
  return null;
}

// Press on a checkbox/row and drag across others to set them all to the same
// state (the value the first one flips to) — fast way to (un)check a range.
function _enableDragSelect(panel) {
  let dragging = false;
  let paintValue = false;
  let suppressClick = false;

  function paint(cb) {
    if (cb && cb.checked !== paintValue) {
      cb.checked = paintValue;
      cb.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  panel.addEventListener("mousedown", (e) => {
    suppressClick = false;
    if (e.button !== 0) return;
    if (e.target.closest && e.target.closest(
        "select, button, .funpairdl-section-toggle, .funpairdl-tag-bundle, " +
        ".funpairdl-item-group-select, .funpairdl-drag-handle")) return;
    const cb = _dragTargetCheckbox(e.target);
    if (!cb) return;
    dragging = true;
    paintValue = !cb.checked;
    paint(cb);
    suppressClick = true;   // we toggled manually; cancel the native click
    e.preventDefault();     // also stops text selection while dragging
  });

  panel.addEventListener("mouseover", (e) => {
    if (!dragging) return;
    paint(_dragTargetCheckbox(e.target));
  });

  // Cancel the native toggle that would otherwise undo our manual mousedown
  // toggle (mouseup fires before click, so we clear the flag here, not on up).
  panel.addEventListener("click", (e) => {
    if (suppressClick && _dragTargetCheckbox(e.target)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      suppressClick = false;
    }
  }, true);

  document.addEventListener("mouseup", () => { dragging = false; });
}

// Drag an item by its grip handle and drop it onto any group block to move it
// there. If the grabbed item is checked and other items are too, the whole
// checked selection moves together — so the fast workflow is: drag-select a
// range of checkboxes, then drag one handle to relocate them all at once.
// Uses event delegation on the panel, so it survives group re-renders (which
// detach/re-attach item nodes) and only needs wiring once. Single mode only.
function _enableDragToGroup(panel, parsed) {
  let draggedKeys = [];

  // Plain drag moves the one row under the grip; Ctrl/Shift held at drag
  // start brings every checked row along (same rule as collection mode).
  function _itemsToMove(item, multi) {
    if (!multi) return [item];
    const checked = [...panel.querySelectorAll(".funpairdl-item[data-key]")].filter((it) => {
      const c = it.querySelector('input[type="checkbox"]');
      return c && c.checked;
    });
    return checked.length > 1 ? checked : [item];
  }

  function _clearHighlights() {
    panel.querySelectorAll(".funpairdl-group-block.funpairdl-drag-over")
      .forEach((b) => b.classList.remove("funpairdl-drag-over"));
  }

  panel.addEventListener("dragstart", (e) => {
    const handle = e.target.closest && e.target.closest(".funpairdl-drag-handle");
    if (!handle) return;
    const item = handle.closest(".funpairdl-item[data-key]");
    if (!item) return;
    const moving = _itemsToMove(item, e.ctrlKey || e.shiftKey || e.metaKey);
    draggedKeys = moving.map((it) => it.dataset.key);
    moving.forEach((it) => it.classList.add("funpairdl-dragging"));
    e.dataTransfer.effectAllowed = "move";
    // Setting data is required for the drop event to fire in some engines.
    try { e.dataTransfer.setData("text/plain", draggedKeys.join(",")); } catch (_) {}
  });

  function _clearWorkHighlights() {
    panel.querySelectorAll(".funpairdl-work-group.funpairdl-drag-over")
      .forEach((g) => g.classList.remove("funpairdl-drag-over"));
  }

  panel.addEventListener("dragover", (e) => {
    if (draggedKeys.length === 0) return;
    // A work group (pairing preview inside Main) is a drop target of its own.
    const wg = e.target.closest && e.target.closest(".funpairdl-work-group");
    if (wg) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      _clearHighlights();
      if (!wg.classList.contains("funpairdl-drag-over")) {
        _clearWorkHighlights();
        wg.classList.add("funpairdl-drag-over");
      }
      return;
    }
    const block = e.target.closest && e.target.closest(".funpairdl-group-block");
    if (!block) return;
    e.preventDefault();            // mark this a valid drop target
    e.dataTransfer.dropEffect = "move";
    _clearWorkHighlights();
    if (!block.classList.contains("funpairdl-drag-over")) {
      _clearHighlights();
      block.classList.add("funpairdl-drag-over");
    }
  });

  panel.addEventListener("drop", (e) => {
    if (draggedKeys.length === 0) return;
    const wg = e.target.closest && e.target.closest(".funpairdl-work-group");
    if (wg) {
      e.preventDefault();
      _dropRowsOnWorkGroup(panel, parsed, draggedKeys, wg);
      _updateInheritancePreviews(panel, parsed);
      return;
    }
    const block = e.target.closest && e.target.closest(".funpairdl-group-block");
    if (!block) return;
    e.preventDefault();
    const target = block.dataset.group;
    for (const key of draggedKeys) {
      const item = panel.querySelector(`.funpairdl-item[data-key="${key}"]`);
      if (item) _moveItemToGroup(panel, parsed, item, target);
    }
    _updateInheritancePreviews(panel, parsed);
    _scheduleWorkPlan(panel, parsed);
  });

  panel.addEventListener("dragend", () => {
    panel.querySelectorAll(".funpairdl-dragging").forEach((it) => it.classList.remove("funpairdl-dragging"));
    _clearHighlights();
    _clearWorkHighlights();
    draggedKeys = [];
  });

  // A bare click on the grip would otherwise toggle the row's checkbox (it
  // lives inside the <label>). Swallow it in the capture phase so grabbing
  // the handle never flips the selection.
  panel.addEventListener("click", (e) => {
    if (e.target.closest && e.target.closest(".funpairdl-drag-handle")) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
}

// ─── Bundle sub-groups: the backend's planned split, draggable ───
//
// A pixeldrain list / MEGA or GoFile folder often holds several works. The
// backend splits such a bundle into one pair per work by name matching at
// download time — invisible to the user until folders appear, and wrong
// pairings could not be corrected. The bundle dropdown now asks the backend
// for that plan up front (/bundle/plan — the same code that will run) and
// shows it as sub-groups; files can be dragged between them, groups renamed
// or added, and the arrangement travels with the send as `bundle_plan`.

function _bundleFileRowHTML(f, probeKey) {
  const fname = escapeAttr(f.name);
  const fsize = f.size ? formatSize(f.size) : "";
  const furl = escapeAttr(f.url || "");
  return `<label class="funpairdl-bundle-file funpairdl-bundle-selectable" title="${fname}" data-file-url="${furl}">
    <span class="funpairdl-drag-handle funpairdl-bundle-grip" draggable="true" title="拖曳到其他子組" hidden>⠿</span>
    <input type="checkbox" class="funpairdl-bundle-cb"
           data-probe-key="${probeKey}"
           data-file-url="${furl}"
           data-file-name="${fname}"
           data-duration="${Number(f.duration) || ""}" data-width="${Number(f.width) || ""}" data-height="${Number(f.height) || ""}" checked>
    <span class="funpairdl-bundle-fname">${fname}</span>
    <span class="funpairdl-bundle-fsize">${fsize}</span>
  </label>`;
}

// Split a bundle's file list the way send does: funscripts vs everything
// else (the backend types the rest by extension).
function _bundleVideosAndScripts(files) {
  const videos = [];
  const scripts = [];
  for (const f of files || []) {
    if (!f || !f.url) continue;
    const entry = { url: f.url, name: f.name || "" };
    if ((f.name || "").toLowerCase().endsWith(".funscript")) scripts.push(entry);
    else videos.push(entry);
  }
  return { videos, scripts };
}

async function _planBundleLayout(panel, parsed, dropdown, files, probeKey) {
  const { videos, scripts } = _bundleVideosAndScripts(files);
  if (videos.length < 2) return;
  let plan = null;
  try {
    plan = await _sendMsg("bundle-plan", { name: parsed.title || "", videos, scripts });
  } catch (e) { plan = null; }
  if (!plan || !plan.split || !Array.isArray(plan.groups) || plan.groups.length < 2) return;
  if (!dropdown.parentNode) return;
  _renderBundleGroups(panel, dropdown, plan.groups);
}

function _bundleGroupEl(name, userMade, basis) {
  const el = document.createElement("div");
  el.className = "funpairdl-bundle-group";
  if (userMade) el.dataset.user = "1";
  el.dataset.basis = basis || "";
  el.innerHTML = `<div class="funpairdl-bundle-group-header">
      <input type="text" class="funpairdl-alt-name-input funpairdl-bundle-group-name"
             placeholder="子組名稱(資料夾名)" value="${escapeAttr(name)}">
      ${_basisTagHTML(basis || "")}<span class="funpairdl-bundle-group-count"></span>
      <button class="funpairdl-group-remove funpairdl-bundle-group-remove" type="button"
              title="解散此子組,檔案併回第一組">✕</button>
    </div>`;
  return el;
}

function _bundleGroupName(groupEl) {
  const inp = groupEl.querySelector(".funpairdl-bundle-group-name");
  return inp ? inp.value.trim() : "";
}

function _refreshBundleGroupCounts(dropdown) {
  dropdown.querySelectorAll(".funpairdl-bundle-group").forEach((g) => {
    let v = 0, s = 0;
    g.querySelectorAll(".funpairdl-bundle-file").forEach((row) => {
      const cb = row.querySelector(".funpairdl-bundle-cb");
      if ((cb && cb.dataset.fileName || "").toLowerCase().endsWith(".funscript")) s++; else v++;
    });
    const badge = g.querySelector(".funpairdl-bundle-group-count");
    if (badge) badge.textContent = [v ? `${v}V` : "", s ? `${s}S` : ""].filter(Boolean).join(" + ") || "empty";
  });
}

// Record the labels of every row so send-time has a full url → label map.
function _syncBundlePlanFromDom(panel, dropdown) {
  if (!panel._bundlePlan) panel._bundlePlan = {};
  dropdown.querySelectorAll(".funpairdl-bundle-group").forEach((g) => {
    const name = _bundleGroupName(g);
    g.querySelectorAll(".funpairdl-bundle-file[data-file-url]").forEach((row) => {
      if (name) panel._bundlePlan[row.dataset.fileUrl] = name;
      else delete panel._bundlePlan[row.dataset.fileUrl];
    });
  });
}

// Move rows into the groups their labels name, creating groups as needed.
// Idempotent — the batch card replays a saved plan through this repeatedly
// while the dropdowns are still appearing.
function _applyBundlePlanToDom(dropdown, plan) {
  if (!plan || !dropdown.querySelector(".funpairdl-bundle-group")) return false;
  let changed = false;
  dropdown.querySelectorAll(".funpairdl-bundle-file[data-file-url]").forEach((row) => {
    const label = plan[row.dataset.fileUrl];
    if (!label) return;
    const groups = [...dropdown.querySelectorAll(".funpairdl-bundle-group")];
    let target = groups.find((g) => _bundleGroupName(g) === label);
    if (!target) {
      target = _bundleGroupEl(label, true);
      const addBtn = dropdown.querySelector(".funpairdl-bundle-add-group");
      if (addBtn) addBtn.before(target); else dropdown.appendChild(target);
      changed = true;
    }
    if (row.parentNode !== target) { target.appendChild(row); changed = true; }
  });
  if (changed) {
    // Backend-made groups emptied by the plan disappear; user-made stay.
    dropdown.querySelectorAll(".funpairdl-bundle-group").forEach((g) => {
      if (!g.dataset.user && !g.querySelector(".funpairdl-bundle-file")) g.remove();
    });
    _refreshBundleGroupCounts(dropdown);
  }
  return changed;
}

function _renderBundleGroups(panel, dropdown, groups) {
  if (!panel._bundlePlan) panel._bundlePlan = {};
  const rows = new Map();
  dropdown.querySelectorAll(".funpairdl-bundle-file[data-file-url]").forEach((row) => {
    rows.set(row.dataset.fileUrl, row);
    const grip = row.querySelector(".funpairdl-bundle-grip");
    if (grip) grip.hidden = false;
  });

  const hint = document.createElement("div");
  hint.className = "funpairdl-bundle-plan-hint";
  hint.textContent = `這個 bundle 會拆成 ${groups.length} 組(每組一個資料夾);可拖曳檔案調整、改名或新增子組`;
  dropdown.appendChild(hint);

  const placed = new Set();
  groups.forEach((g, i) => {
    const el = _bundleGroupEl(g.name || `Group ${i + 1}`, false, g.basis || "");
    for (const url of [...(g.videos || []), ...(g.scripts || [])]) {
      const row = rows.get(url);
      if (row && !placed.has(url)) { el.appendChild(row); placed.add(url); }
    }
    dropdown.appendChild(el);
  });
  // Anything the plan did not mention rides with the first group.
  const first = dropdown.querySelector(".funpairdl-bundle-group");
  for (const [url, row] of rows) if (!placed.has(url) && first) first.appendChild(row);

  const addBtn = document.createElement("button");
  addBtn.type = "button";
  addBtn.className = "funpairdl-add-alt-btn funpairdl-bundle-add-group";
  addBtn.textContent = "+ 新增子組";
  dropdown.appendChild(addBtn);

  // A plan restored from the batch card (or set by an earlier render) wins
  // over the backend's suggestion for the files it names.
  _applyBundlePlanToDom(dropdown, panel._bundlePlan);
  _syncBundlePlanFromDom(panel, dropdown);
  // The backend's split is a guess, like the work plan's: a reply's pack
  // planned here before the video plan moved it into Main must not pin
  // those labels as the user's (the post's video left its script's work).
  panel._packSeeded = panel._packSeeded || {};
  groups.forEach((g, i) => {
    const name = g.name || `Group ${i + 1}`;
    for (const url of [...(g.videos || []), ...(g.scripts || [])]) {
      if (panel._bundlePlan[url] === name) panel._packSeeded[url] = name;
    }
  });
  _refreshBundleGroupCounts(dropdown);
  _wireBundleGroups(panel, dropdown);
}

function _wireBundleGroups(panel, dropdown) {
  const touched = () => {
    _syncBundlePlanFromDom(panel, dropdown);
    _refreshBundleGroupCounts(dropdown);
    panel.dispatchEvent(new Event("change", { bubbles: true }));
  };

  dropdown.addEventListener("input", (e) => {
    if (e.target.classList && e.target.classList.contains("funpairdl-bundle-group-name")) touched();
  });
  dropdown.addEventListener("click", (e) => {
    const rm = e.target.closest && e.target.closest(".funpairdl-bundle-group-remove");
    if (rm) {
      e.preventDefault(); e.stopPropagation();
      const g = rm.closest(".funpairdl-bundle-group");
      const groups = [...dropdown.querySelectorAll(".funpairdl-bundle-group")];
      if (!g || groups.length <= 1) return;
      const dest = groups.find((x) => x !== g);
      g.querySelectorAll(".funpairdl-bundle-file").forEach((row) => dest.appendChild(row));
      g.remove();
      touched();
      return;
    }
    const add = e.target.closest && e.target.closest(".funpairdl-bundle-add-group");
    if (add) {
      e.preventDefault(); e.stopPropagation();
      const n = dropdown.querySelectorAll(".funpairdl-bundle-group").length + 1;
      const g = _bundleGroupEl(`新子組 ${n}`, true);
      add.before(g);
      touched();
      const inp = g.querySelector(".funpairdl-bundle-group-name");
      if (inp) { inp.focus(); inp.select(); }
      return;
    }
    // Typing in the name field must not toggle checkboxes or fold sections.
    if (e.target.classList && e.target.classList.contains("funpairdl-bundle-group-name")) {
      e.stopPropagation();
    }
  });

  let dragged = null;
  dropdown.addEventListener("dragstart", (e) => {
    const grip = e.target.closest && e.target.closest(".funpairdl-bundle-grip");
    if (!grip) return;
    e.stopPropagation();  // not a section/group row — keep the panel handlers out
    dragged = grip.closest(".funpairdl-bundle-file");
    if (!dragged) return;
    dragged.classList.add("funpairdl-dragging");
    e.dataTransfer.effectAllowed = "move";
    try { e.dataTransfer.setData("text/plain", dragged.dataset.fileUrl || ""); } catch (_) {}
  });
  dropdown.addEventListener("dragover", (e) => {
    if (!dragged) return;
    const g = e.target.closest && e.target.closest(".funpairdl-bundle-group");
    if (!g) return;
    e.preventDefault(); e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    dropdown.querySelectorAll(".funpairdl-bundle-group.funpairdl-drag-over")
      .forEach((x) => { if (x !== g) x.classList.remove("funpairdl-drag-over"); });
    g.classList.add("funpairdl-drag-over");
  });
  dropdown.addEventListener("drop", (e) => {
    if (!dragged) return;
    const g = e.target.closest && e.target.closest(".funpairdl-bundle-group");
    if (!g) return;
    e.preventDefault(); e.stopPropagation();
    if (dragged.parentNode !== g) { g.appendChild(dragged); touched(); }
  });
  dropdown.addEventListener("dragend", () => {
    if (dragged) dragged.classList.remove("funpairdl-dragging");
    dragged = null;
    dropdown.querySelectorAll(".funpairdl-drag-over").forEach((x) => x.classList.remove("funpairdl-drag-over"));
  });
}

// ─── Media hints: thumbnail + scene tags on a video row ───
//
// e621 posts in one topic often share a title, so the row text alone can't
// say which scene a video is. The probe returns the post's thumbnail and
// tags; the row gets a 🖼 that shows the thumbnail on hover and a short
// scene-tag line, so the user can tell the videos apart and check the
// pairing preview against them.

// Whole-word scene vocabulary (tags are matched with underscores as
// spaces, so "blowjob_face" hits "blowjob" but "bedroom_eyes" is not "bed").
const _SCENE_TAG_RE = /\b(position|sex|oral|fellatio|blowjob|shower|kneel\w*|stand\w*|sitting|lying|behind|front|cowgirl|missionary|doggy\w*|riding|handjob|footjob|titjob|anal|vaginal|masturbat\w*|69|facesit\w*|dominant|submissive|pov|outdoors?|indoors?|sofa|pool|bath\w*|loop|animated)\b/i;

function _sceneTags(tags, limit) {
  const uniq = [...new Set((tags || []).map((t) => String(t).trim().replace(/_/g, " ")).filter(Boolean))];
  const isScene = (t) => _SCENE_TAG_RE.test(t);
  const scene = uniq.filter(isScene);
  const rest = uniq.filter((t) => !isScene(t));
  return [...scene, ...rest].slice(0, limit);
}

let _thumbPop = null;
function _showThumbPop(src, x, y) {
  if (!_thumbPop) {
    _thumbPop = document.createElement("div");
    _thumbPop.className = "funpairdl-thumb-pop";
    _thumbPop.innerHTML = `<img alt="">`;
    document.body.appendChild(_thumbPop);
  }
  const img = _thumbPop.querySelector("img");
  if (img.getAttribute("src") !== src) img.setAttribute("src", src);
  _thumbPop.style.left = `${Math.max(8, x - 260)}px`;
  _thumbPop.style.top = `${Math.max(8, y - 20)}px`;
  _thumbPop.hidden = false;
}
function _hideThumbPop() { if (_thumbPop) _thumbPop.hidden = true; }

function _attachMediaHints(item, info) {
  if (!item || !info) return;
  const tags = Array.isArray(info.tags) ? info.tags : [];
  const thumb = info.thumbnail || "";
  if (!tags.length && !thumb) return;
  if (item.querySelector(".funpairdl-media-hints")) return;
  const wrap = document.createElement("span");
  wrap.className = "funpairdl-media-hints";
  if (thumb) {
    const icon = document.createElement("span");
    icon.className = "funpairdl-thumb-icon";
    icon.textContent = "🖼";
    icon.title = "懸停預覽縮圖";
    icon.addEventListener("mouseenter", (e) => _showThumbPop(thumb, e.clientX, e.clientY));
    icon.addEventListener("mousemove", (e) => _showThumbPop(thumb, e.clientX, e.clientY));
    icon.addEventListener("mouseleave", _hideThumbPop);
    icon.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); });
    wrap.appendChild(icon);
  }
  if (tags.length) {
    const line = document.createElement("span");
    line.className = "funpairdl-scene-tags";
    line.textContent = _sceneTags(tags, 5).join(" · ");
    line.title = _sceneTags(tags, 40).join(", ");
    wrap.appendChild(line);
  }
  const size = item.querySelector(".funpairdl-size");
  if (size) size.before(wrap); else item.appendChild(wrap);
}

// ─── Single mode: pairing preview for the Main group ───
//
// Main often holds several videos — mirrors of one work on different hosts,
// or genuinely different works — plus a pile of scripts, and nothing said
// which script belongs to which video, or whether the videos are the same
// work at all. The backend decides that at download time (one folder per
// work). Ask it up front, show the answer under Main as "work groups", tag
// each row with its group, and let the user drag rows onto a group (or a new
// one) to correct it. Corrections travel as bundle_plan (row url → label).

const WORK_PLAN_DEBOUNCE_MS = 700;
const _WORK_COLORS = ["#4a90d9", "#2e9e6a", "#c2842a", "#8b5cf6", "#d9534f", "#0ea5b7"];

function _scheduleWorkPlan(panel, parsed) {
  if (!parsed || parsed.mode !== "single") return;
  if (panel._workPlanTimer) clearTimeout(panel._workPlanTimer);
  panel._workPlanTimer = setTimeout(() => { _refreshWorkPlan(panel, parsed); }, WORK_PLAN_DEBOUNCE_MS);
  // Re-plan whenever a row is (un)checked — wired once per panel.
  if (!panel._workPlanWatch) {
    panel._workPlanWatch = true;
    panel.addEventListener("change", (e) => {
      const t = e.target;
      if (t && t.matches && t.matches('.funpairdl-item input[type="checkbox"][name="video"], .funpairdl-item input[type="checkbox"][name="script"], .funpairdl-bundle-cb')) {
        _scheduleWorkPlan(panel, parsed);
      }
    });
  }
}

// Plain (non-bundle) rows currently in Main AND checked — the set that will
// actually be sent. Unchecking a video changes the answer (one video left
// can only be one work), so the preview follows the checkboxes.
function _mainWorkRows(panel, parsed) {
  const body = panel.querySelector('.funpairdl-group-body[data-group="Main"]');
  const videos = [];
  const scripts = [];
  if (!body) return { videos, scripts };
  body.querySelectorAll(".funpairdl-item[data-key]").forEach((row) => {
    const cb = row.querySelector('input[type="checkbox"][name]');
    // A video the plan itself set aside (script-less) stays in view, so a
    // later plan can give it its scripts back.
    if (cb && !cb.checked && !(row.dataset.scriptless && !row.dataset.touched)) {
      _setWorkBadge(row, null);
      return;
    }
    const idx = parseInt(row.dataset.index);
    if (row.dataset.kind === "video") {
      const v = parsed.videos[idx];
      if (!v) return;
      // A pack's ticked files are rows of the plan like any link — the
      // files are what is sent. (Before its listing arrives a pack is no
      // row at all: "Work.mp4 + scripts" is not a script-less work.)
      const packCbs = [...panel.querySelectorAll(`.funpairdl-bundle-cb[data-probe-key="${row.dataset.key}"]`)];
      if (packCbs.length) {
        for (const bcb of packCbs) {
          const url = bcb.dataset.fileUrl || "";
          const name = bcb.dataset.fileName || "";
          const fileRow = bcb.closest(".funpairdl-bundle-file") || row;
          if (!url) continue;
          if (!bcb.checked && !(fileRow.dataset.scriptless && !fileRow.dataset.touched)) {
            _setWorkBadge(fileRow, null);
            continue;
          }
          if (/\.funscript$/i.test(name)) {
            scripts.push({ url, name, row: fileRow, cb: bcb, duration: 0, link: "" });
          } else if (_isVideoFileName(name)) {
            videos.push({ url, name, row: fileRow, cb: bcb, hints: "", work: _planWork(panel, url),
                          duration: _planDuration(panel, parsed, url, Number(bcb.dataset.duration) || 0) });
          }
        }
        return;
      }
      if (v.isBundle || v.probedIsBundle || isBundleUrl(v.url)) return;
      videos.push({
        url: v.url, name: v.probedFilename || "", row,
        hints: (v.probedTags || []).join(" "), work: _planWork(panel, v.url),
        duration: _planDuration(panel, parsed, v.url, v.probedDuration || 0),
      });
    } else if (row.dataset.kind === "script") {
      const s = parsed.scripts[idx];
      if (s) scripts.push({
        url: s.url, name: s.filename || "", row,
        duration: s.probedDuration || 0, link: s.probedLink || "",
      });
    }
  });
  return { videos, scripts };
}

// The work a video belongs to in the video plan (its group key): a render
// and the variant the user said it has share one, and the work plan keeps
// them together. The plan's own variants are guesses (the song's video
// beside its HMV, a reply's copy) the script-less rule still weighs.
function _planWork(panel, url) {
  const plan = panel._videoPlan;
  const g = plan && (plan.groups || []).find((gr) => gr.chosen === url);
  if (!g || (g.kind !== "primary" && g.kind !== "variant")) return "";
  if (g.kind === "variant" && (panel._encodeDecisions || {})[url] !== "variant") return "";
  return String(g.key || "");
}

// The length of a planned video: its own probe's, else a copy's in its
// plan group (a pack file is never probed; the streaming copy beside it is).
function _planDuration(panel, parsed, url, own) {
  if (own) return own;
  const plan = panel._videoPlan;
  if (!plan) return 0;
  const g = (plan.groups || []).find((gr) => gr.members && Object.prototype.hasOwnProperty.call(gr.members, url));
  if (!g) return 0;
  const byUrl = new Map((parsed.videos || []).map((v) => [v.url, v]));
  for (const u of Object.keys(g.members)) {
    const v = byUrl.get(u);
    if (v && v.probedDuration && g.members[u] !== "dead") return v.probedDuration;
  }
  return 0;
}

// Pure: display groups from the rows' labels — plan order first, then
// user-added empty groups, then an implicit "auto" bucket for unlabelled
// rows. Each group: { name, user, videos: [row entries], scripts: [...] }.
function _workPlanGroups(rows, plan, extraNames, order) {
  const groups = [];
  const byName = new Map();
  const get = (name, user) => {
    if (!byName.has(name)) {
      const g = { name, user: !!user, videos: [], scripts: [] };
      byName.set(name, g);
      groups.push(g);
    }
    return byName.get(name);
  };
  for (const n of order || []) get(n, false);
  for (const n of extraNames || []) get(n, true);
  const auto = { name: "", user: false, videos: [], scripts: [] };
  for (const r of rows.videos) (plan[r.url] ? get(plan[r.url], false) : auto).videos.push(r);
  for (const r of rows.scripts) (plan[r.url] ? get(plan[r.url], false) : auto).scripts.push(r);
  if (auto.videos.length || auto.scripts.length) groups.push(auto);
  return groups;
}

function _workPlanBlock(panel) {
  const main = panel.querySelector('.funpairdl-group-block[data-group="Main"]');
  if (!main) return null;
  let block = main.querySelector(".funpairdl-work-plan");
  if (!block) {
    block = document.createElement("div");
    block.className = "funpairdl-work-plan";
    const body = main.querySelector(".funpairdl-group-body");
    if (body) body.after(block); else main.appendChild(block);
  }
  return block;
}

function _setWorkBadge(row, idx, color) {
  let badge = row.querySelector(".funpairdl-tag-work");
  if (idx == null) { if (badge) badge.remove(); return; }
  if (!badge) {
    badge = document.createElement("span");
    badge.className = "funpairdl-tag-work";
    const size = row.querySelector(".funpairdl-size");
    if (size) size.before(badge); else row.appendChild(badge);
  }
  badge.textContent = `組${idx + 1}`;
  badge.style.background = color;
}

async function _refreshWorkPlan(panel, parsed) {
  if (!panel._bundlePlan) panel._bundlePlan = {};
  if (!panel._workGroupsExtra) panel._workGroupsExtra = [];
  const block = _workPlanBlock(panel);
  if (!block) return;
  const rows = _mainWorkRows(panel, parsed);
  const all = [...rows.videos, ...rows.scripts];
  // Main's rows still wearing a pack's own guessed sub-group label: that
  // guess is this plan's to replace, like its own seeds.
  for (const r of all) {
    const lb = panel._bundlePlan[r.url];
    if (lb && (panel._packSeeded || {})[r.url] === lb) {
      panel._workPlanSeeded = panel._workPlanSeeded || {};
      panel._workPlanSeeded[r.url] = lb;
    }
  }
  if (rows.videos.length < 2 && panel._workGroupsExtra.length === 0) {
    block.hidden = true;
    for (const r of all) _setWorkBadge(r.row, null);
    // Labels an earlier (larger) preview seeded are no plan any more.
    for (const [u, name] of Object.entries(panel._workPlanSeeded || {})) {
      if (panel._bundlePlan[u] === name) delete panel._bundlePlan[u];
    }
    panel._workPlanSeeded = {};
    panel._workPlanKey = "";
    // One video = one work: nothing is split, nothing is guessed.
    panel._workPlanSplit = false;
    panel._workScriptBasis = {};
    return;
  }
  block.hidden = false;

  // Ask the backend once per distinct row set; drags and renames only
  // re-render.
  const key = JSON.stringify([
    rows.videos.map((r) => [r.url, r.name, r.hints || "", r.duration || 0, r.work || ""]),
    rows.scripts.map((r) => [r.url, r.name, r.duration || 0, r.link || ""]),
  ]);
  if (panel._workPlanKey !== key) {
    const seq = (panel._workPlanSeq = (panel._workPlanSeq || 0) + 1);
    let plan = null;
    try {
      plan = await _sendMsg("bundle-plan", {
        name: parsed.title || "",
        videos: rows.videos.map((r) => ({
          url: r.url, name: r.name, hints: r.hints || "", duration: r.duration || null,
          work: r.work || "",
        })),
        scripts: rows.scripts.map((r) => ({
          url: r.url, name: r.name, duration: r.duration || null, link: r.link || "",
        })),
      });
    } catch (e) { plan = null; }
    if (seq !== panel._workPlanSeq) return;   // a newer request superseded this one
    panel._workPlanKey = key;
    // One group is the pair itself (the backend never splits it): its
    // label only names the work, and nothing was guessed apart.
    panel._workPlanSplit = !!(plan && plan.split && Array.isArray(plan.groups) && plan.groups.length >= 2);
    panel._workPlanOrder = [];
    // Labels the backend seeded last time — a row still carrying its seeded
    // label was never touched by the user, so a fresh plan (names change as
    // probes reveal real filenames) may overwrite it. Labels that differ
    // from their seed are the user's and stay.
    const seeded = panel._workPlanSeeded || {};
    const nextSeeded = {};
    panel._workScriptBasis = {};
    if (plan && plan.split && Array.isArray(plan.groups)) {
      // A seed stays a seed while its label is untouched: a row an
      // in-between plan left out (unticked a while, its pack not listed
      // yet) keeps it, so this plan may still move the row. Forgetting it
      // made a stale guess look like the user's and split a work apart.
      for (const [u, name] of Object.entries(seeded)) {
        if (panel._bundlePlan[u] === name) nextSeeded[u] = name;
      }
      for (const g of plan.groups) {
        const name = g.name || "";
        if (!name) continue;
        panel._workPlanOrder.push(name);
        for (const u of [...(g.videos || []), ...(g.scripts || [])]) {
          const cur = panel._bundlePlan[u];
          if (!cur || cur === seeded[u]) panel._bundlePlan[u] = name;
          nextSeeded[u] = name;
        }
        for (const [u, b] of Object.entries(g.script_basis || {})) panel._workScriptBasis[u] = b;
      }
    } else {
      // Mirrors / one work: drop labels that were only ever seeded.
      for (const [u, name] of Object.entries(seeded)) {
        if (panel._bundlePlan[u] === name) delete panel._bundlePlan[u];
      }
    }
    panel._workPlanSeeded = nextSeeded;
    panel._workPlanLast = plan;
  }
  _applyScriptless(panel, parsed, rows);
  _renderWorkPlan(panel, parsed);
}

// When the post splits into works and only some have scripts, the
// script-less ones are other posts' videos linked for reference (a series'
// earlier parts): they stay home. A post with no scripts at all is a
// video-only post and is left alone. Decided only once every probe has
// answered — a plan made before the scripts' lengths and links arrive pairs
// by order and would set the wrong video aside — and undone for a video
// the settled plan gives scripts after all.
function _applyScriptless(panel, parsed, rows) {
  if (!panel._probesSettled) return;
  const plan = panel._workPlanLast;
  const bare = new Set();
  if (plan && plan.split && Array.isArray(plan.groups)) {
    const withScripts = plan.groups.filter((g) => (g.scripts || []).length > 0);
    if (withScripts.length > 0 && withScripts.length < plan.groups.length) {
      for (const g of plan.groups) {
        if ((g.scripts || []).length === 0) for (const u of (g.videos || [])) bare.add(u);
      }
    }
  }
  panel._workPlanScriptless = 0;
  let restored = false;
  for (const r of rows.videos) {
    if (r.row.dataset.touched) continue;
    const cb = r.cb || r.row.querySelector('input[type="checkbox"][name]');
    if (bare.has(r.url)) {
      panel._workPlanScriptless += 1;
      if (r.row.dataset.scriptless) continue;
      r.row.dataset.scriptless = "1";
      _setChecked(panel, cb, false);
      _setRowTag(r.row, "unrelated", "無腳本，略過", "這支影片配不到帖子裡的任何腳本；要的話自己勾");
    } else if (r.row.dataset.scriptless) {
      delete r.row.dataset.scriptless;
      _setRowTag(r.row, "", "");
      _setChecked(panel, cb, true);
      restored = true;
    }
  }
  // A video back in play: the video plan tags and picks it again.
  if (restored) { panel._videoPlanKey = null; _scheduleVideoPlan(panel, parsed); }
}

function _renderWorkPlan(panel, parsed) {
  const block = _workPlanBlock(panel);
  if (!block) return;
  const rows = _mainWorkRows(panel, parsed);
  const groups = _workPlanGroups(rows, panel._bundlePlan || {}, panel._workGroupsExtra || [], panel._workPlanOrder || []);
  const labelled = groups.filter((g) => g.name);
  const nVideos = rows.videos.length;
  const nScripts = rows.scripts.length;

  let head;
  if (labelled.length === 0) {
    head = `✔ 送出後是同一部作品:${nVideos} 個影片互為鏡像(只會下載勾選的),${nScripts} 支腳本都屬於它。`;
  } else if (labelled.length === 1 && groups.length === 1) {
    head = `✔ 送出後是同一部作品:${nVideos} 支影片——腳本以其命名的那支為主,其餘長度相同的存成變體;${nScripts} 支腳本都屬於它。`;
  } else {
    head = `送出後會拆成 ${labelled.length} 個作品(每個一個資料夾);每組標籤是配對依據,橘色的「順序(猜測)」請自行核對;拖曳列到組上可調整,組名即資料夾名。`;
  }
  const seeded = panel._workPlanSeeded || {};
  const scriptBasis = panel._workScriptBasis || {};
  let html = `<div class="funpairdl-work-plan-head">${escapeAttr(head)}</div>`;
  groups.forEach((g, i) => {
    const color = _WORK_COLORS[i % _WORK_COLORS.length];
    const title = g.name
      ? `<input type="text" class="funpairdl-alt-name-input funpairdl-work-group-name" data-old="${escapeAttr(g.name)}" value="${escapeAttr(g.name)}" placeholder="作品名稱(資料夾名)">`
      : `<span class="funpairdl-work-group-auto">其餘(依名稱自動配對)</span>`;
    // A script the user dragged (label differs from the backend's seed) is
    // "plan"; otherwise what the backend reported for it.
    const basisOf = (r) => {
      const lb = (panel._bundlePlan || {})[r.url];
      if (lb && seeded[r.url] && lb !== seeded[r.url]) return "plan";
      if (lb && !seeded[r.url]) return "plan";
      return scriptBasis[r.url] || "";
    };
    const members = [
      ...g.videos.map((r) => {
        const label = (r.row.querySelector(".funpairdl-label") || {}).textContent || r.name || r.url;
        const scene = _sceneTags(r.hints ? r.hints.split(" ") : [], 4).join(", ");
        const dur = formatDuration(r.duration);
        return `<span class="funpairdl-work-member funpairdl-work-member-v">🎬 ${escapeAttr(label)}${dur ? ` <b>${dur}</b>` : ""}${scene ? ` <i>(${escapeAttr(scene)})</i>` : ""}</span>`;
      }),
      ...g.scripts.map((r) => {
        const dur = formatDuration(r.duration);
        return `<span class="funpairdl-work-member">📜 ${escapeAttr(r.name || r.url)}${dur ? ` <b>${dur}</b>` : ""}</span>`;
      }),
    ].join("");
    const gBasis = g.name ? _weakestBasis(g.scripts.map(basisOf)) : "";
    const remove = g.name && g.user && g.videos.length === 0 && g.scripts.length === 0
      ? `<button class="funpairdl-group-remove funpairdl-work-group-remove" type="button" data-name="${escapeAttr(g.name)}" title="移除空的作品組">✕</button>` : "";
    html += `<div class="funpairdl-work-group" data-name="${escapeAttr(g.name)}" style="border-left-color:${color}">
      <div class="funpairdl-work-group-header"><span class="funpairdl-tag-work" style="background:${color}">組${i + 1}</span>${title}
        ${_basisTagHTML(gBasis)}<span class="funpairdl-work-group-count">${g.videos.length}V + ${g.scripts.length}S</span>${remove}</div>
      <div class="funpairdl-work-members">${members || '<span class="funpairdl-work-empty">拖曳列到這裡</span>'}</div>
    </div>`;
    for (const r of [...g.videos, ...g.scripts]) _setWorkBadge(r.row, groups.length > 1 ? i : null, color);
  });
  html += `<button type="button" class="funpairdl-add-alt-btn funpairdl-work-add">+ 新增作品組</button>`;
  block.innerHTML = html;
  if (!block._wired) { _wireWorkPlan(panel, parsed, block); block._wired = true; }
}

function _wireWorkPlan(panel, parsed, block) {
  const touched = () => {
    _renderWorkPlan(panel, parsed);
    panel.dispatchEvent(new Event("change", { bubbles: true }));
  };
  block.addEventListener("click", (e) => {
    const add = e.target.closest && e.target.closest(".funpairdl-work-add");
    if (add) {
      e.preventDefault(); e.stopPropagation();
      let n = 1;
      const taken = new Set([...(panel._workPlanOrder || []), ...(panel._workGroupsExtra || []), ...Object.values(panel._bundlePlan || {})]);
      while (taken.has(`作品 ${n}`)) n++;
      panel._workGroupsExtra.push(`作品 ${n}`);
      touched();
      return;
    }
    const rm = e.target.closest && e.target.closest(".funpairdl-work-group-remove");
    if (rm) {
      e.preventDefault(); e.stopPropagation();
      panel._workGroupsExtra = (panel._workGroupsExtra || []).filter((n) => n !== rm.dataset.name);
      touched();
      return;
    }
    if (e.target.classList && e.target.classList.contains("funpairdl-work-group-name")) e.stopPropagation();
  });
  block.addEventListener("change", (e) => {
    const inp = e.target;
    if (!inp.classList || !inp.classList.contains("funpairdl-work-group-name")) return;
    e.stopPropagation();
    const oldName = inp.dataset.old;
    const newName = inp.value.trim();
    if (!newName || newName === oldName) { inp.value = oldName; return; }
    for (const [u, lb] of Object.entries(panel._bundlePlan || {})) if (lb === oldName) panel._bundlePlan[u] = newName;
    panel._workPlanOrder = (panel._workPlanOrder || []).map((n) => (n === oldName ? newName : n));
    panel._workGroupsExtra = (panel._workGroupsExtra || []).map((n) => (n === oldName ? newName : n));
    touched();
  });
}

// Drop handling for work groups (called from _enableDragToGroup).
function _dropRowsOnWorkGroup(panel, parsed, keys, groupEl) {
  const name = groupEl.dataset.name || "";
  if (!panel._bundlePlan) panel._bundlePlan = {};
  for (const key of keys) {
    const row = panel.querySelector(`.funpairdl-item[data-key="${key}"]`);
    if (!row) continue;
    const idx = parseInt(row.dataset.index);
    const obj = row.dataset.kind === "video" ? parsed.videos[idx] : parsed.scripts[idx];
    if (!obj) continue;
    if ((parsed.groupState.itemGroup[key] || "Main") !== "Main") _moveItemToGroup(panel, parsed, row, "Main");
    if (name) panel._bundlePlan[obj.url] = name; else delete panel._bundlePlan[obj.url];
  }
  _renderWorkPlan(panel, parsed);
  panel.dispatchEvent(new Event("change", { bubbles: true }));
}

// ─── Collection mode: drag rows between sections ───

function _syncSectionCheckbox(group) {
  if (!group) return;
  const cb = group.querySelector(".funpairdl-section-cb");
  const body = group.querySelector(".funpairdl-section-body");
  if (!cb || !body) return;
  cb.checked = body.querySelector('.funpairdl-item input[type="checkbox"]:checked') !== null;
}

// Recount the "2V + 1S" badges from what each section body holds now.
function _refreshSectionCounts(panel) {
  panel.querySelectorAll(".funpairdl-section-group").forEach((group) => {
    const badge = group.querySelector(".funpairdl-section-count");
    const body = group.querySelector(".funpairdl-section-body");
    if (!badge || !body) return;
    const v = body.querySelectorAll('.funpairdl-item[data-kind="video"]').length;
    const s = body.querySelectorAll('.funpairdl-item[data-kind="script"]').length;
    badge.textContent = [v ? `${v}V` : "", s ? `${s}S` : ""].filter(Boolean).join(" + ") || "empty";
  });
}

/**
 * Move a collection row (and its bundle dropdown) into another section.
 * The row keeps its checkbox name/value — probe results, bundle files and
 * the saved-selection keys all hang off those — and the move is recorded in
 * parsed.sectionOverride, which handleCollectionSend honours. A dropped row
 * is checked so it counts toward its new section right away.
 * Returns true when the row actually changed section.
 */
function _moveItemToSection(panel, parsed, item, target) {
  if (!item) return false;
  const group = panel.querySelector(`.funpairdl-section-group[data-section="${target}"]`);
  const body = group && group.querySelector(".funpairdl-section-body");
  if (!body) return false;
  const from = item.closest(".funpairdl-section-group");
  if (from === group) return false;

  // "home" = the section the row was rendered in; a move back there clears
  // the override instead of recording one.
  if (!item.dataset.home && from) item.dataset.home = from.dataset.section;
  const cb = item.querySelector('input[type="checkbox"][name]');
  if (!parsed.sectionOverride) parsed.sectionOverride = {};
  if (item.dataset.home === String(target)) delete parsed.sectionOverride[item.dataset.key];
  else parsed.sectionOverride[item.dataset.key] = String(target);

  const dropdown = _itemBundleDropdown(item);
  body.appendChild(item);
  if (dropdown) body.appendChild(dropdown);
  if (cb && !cb.checked) cb.checked = true;
  // Show the landing spot; the section starts collapsed.
  if (body.style.display === "none") {
    body.style.display = "block";
    const toggle = group.querySelector(".funpairdl-section-toggle");
    if (toggle) toggle.textContent = "▾";
  }
  _syncSectionCheckbox(from);
  _syncSectionCheckbox(group);
  _refreshSectionCounts(panel);
  return true;
}

function _enableDragToSection(panel, parsed) {
  let draggedKeys = [];

  // Remember where every row started so a move back home clears its
  // override and a removed user group can return its rows.
  panel.querySelectorAll(".funpairdl-item[data-key]").forEach((row) => {
    const g = row.closest(".funpairdl-section-group");
    if (g && !row.dataset.home) row.dataset.home = g.dataset.section;
  });

  // Plain drag moves the one row under the grip. Everything is checked by
  // default in collection mode, so "checked rows travel together" would drag
  // the whole panel — that needs Ctrl/Shift held when the drag starts.
  function _itemsToMove(item, multi) {
    if (!multi) return [item];
    const checked = [...panel.querySelectorAll(".funpairdl-item[data-key]")].filter((it) => {
      const c = it.querySelector('input[type="checkbox"]');
      return c && c.checked;
    });
    return checked.length > 1 ? checked : [item];
  }

  function _clearHighlights() {
    panel.querySelectorAll(".funpairdl-section-group.funpairdl-drag-over")
      .forEach((g) => g.classList.remove("funpairdl-drag-over"));
  }

  panel.addEventListener("dragstart", (e) => {
    const handle = e.target.closest && e.target.closest(".funpairdl-drag-handle");
    if (!handle) return;
    const item = handle.closest(".funpairdl-item[data-key]");
    if (!item) return;
    const moving = _itemsToMove(item, e.ctrlKey || e.shiftKey || e.metaKey);
    draggedKeys = moving.map((it) => it.dataset.key);
    moving.forEach((it) => it.classList.add("funpairdl-dragging"));
    e.dataTransfer.effectAllowed = "move";
    try { e.dataTransfer.setData("text/plain", draggedKeys.join(",")); } catch (_) {}
  });

  panel.addEventListener("dragover", (e) => {
    if (draggedKeys.length === 0) return;
    const group = e.target.closest && e.target.closest(".funpairdl-section-group");
    if (!group) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (!group.classList.contains("funpairdl-drag-over")) {
      _clearHighlights();
      group.classList.add("funpairdl-drag-over");
    }
  });

  panel.addEventListener("drop", (e) => {
    if (draggedKeys.length === 0) return;
    const group = e.target.closest && e.target.closest(".funpairdl-section-group");
    if (!group) return;
    e.preventDefault();
    const target = group.dataset.section;
    let moved = false;
    for (const key of draggedKeys) {
      const item = panel.querySelector(`.funpairdl-item[data-key="${key}"]`);
      if (item && _moveItemToSection(panel, parsed, item, target)) moved = true;
    }
    if (moved) {
      updateSendButton(panel, parsed);
      // Let the batch card autosave pick the move up.
      panel.dispatchEvent(new Event("change", { bubbles: true }));
    }
  });

  panel.addEventListener("dragend", () => {
    panel.querySelectorAll(".funpairdl-dragging").forEach((it) => it.classList.remove("funpairdl-dragging"));
    _clearHighlights();
    draggedKeys = [];
  });

  // A click on the grip must not toggle the row's checkbox (see
  // _enableDragToGroup).
  panel.addEventListener("click", (e) => {
    if (e.target.closest && e.target.closest(".funpairdl-drag-handle")) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
}

// Single-mode master checkbox: toggles every item/bundle checkbox and reflects
// the aggregate state (checked / unchecked / indeterminate).
function _setupSingleSelectAll(panel) {
  const master = panel.querySelector("#funpairdl-select-all");
  if (!master) return;
  const items = () => panel.querySelectorAll(_SELECTABLE_CB);

  master.addEventListener("change", () => {
    items().forEach((cb) => {
      if (cb.checked !== master.checked) {
        cb.checked = master.checked;
        cb.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
  });

  function sync() {
    const all = [...items()];
    const checked = all.filter((c) => c.checked).length;
    master.checked = all.length > 0 && checked === all.length;
    master.indeterminate = checked > 0 && checked < all.length;
  }
  panel.addEventListener("change", (e) => {
    if (e.target !== master && e.target.matches && e.target.matches(_SELECTABLE_CB)) sync();
  });
  // Bundle dropdowns are added asynchronously after probing; re-sync once they
  // settle so the master reflects them too.
  setTimeout(sync, 1500);
}

// ─── Main injection ───

function _parsedTotals(parsed) {
  const totalV = parsed.mode === "collection"
    ? parsed.sections.reduce((n, s) => n + s.videos.length, 0) + (parsed.commentVideos?.length || 0)
    : parsed.videos.length;
  const totalS = parsed.mode === "collection"
    ? parsed.sections.reduce((n, s) => n + s.scripts.length, 0) + (parsed.commentScripts?.length || 0)
    : parsed.scripts.length;
  return { totalV, totalS };
}

function injectButton() {
  if (document.getElementById("funpairdl-send-btn")) return;

  // Warm the link metadata cache so it's ready by the time the user clicks.
  ensureLinkMetadata();

  const parsed = parseAllPosts();
  if (!parsed) return;

  const { totalV, totalS } = _parsedTotals(parsed);

  if (totalV === 0 && totalS === 0) return;

  const btn = document.createElement("button");
  btn.id = "funpairdl-send-btn";

  let countText = `${totalV}V + ${totalS}S`;
  if (parsed.mode === "collection") countText += ` (${parsed.sections.length} sections)`;

  btn.innerHTML = `
    <span class="funpairdl-icon">⬇</span>
    <span class="funpairdl-text">FunPairDL</span>
    <span class="funpairdl-count">${countText}</span>
  `;

  btn.addEventListener("click", async () => {
    let panel = document.getElementById("funpairdl-panel");
    if (panel) {
      // Slide out and remove
      panel.classList.remove("funpairdl-panel-open");
      setTimeout(() => { if (panel.parentNode) panel.remove(); }, 300);
      return;
    }

    // Make sure link metadata is loaded before we parse — it decides whether a
    // file-locker link is a video or a hosted funscript, which drives
    // collection-vs-single mode and folder naming. The whole thread is read
    // so a replacement link in a late reply is in the panel too.
    if (btn._busy) return;
    btn._busy = true;
    const countEl = btn.querySelector(".funpairdl-count");
    if (countEl) countEl.textContent = "讀取全帖…";
    let freshParsed;
    try {
      await ensureLinkMetadata(true);
      freshParsed = parseAllPosts();
    } finally {
      btn._busy = false;
    }
    if (!freshParsed) { if (countEl) countEl.textContent = countText; return; }
    {
      const t = _parsedTotals(freshParsed);
      let txt = `${t.totalV}V + ${t.totalS}S`;
      if (freshParsed.mode === "collection") txt += ` (${freshParsed.sections.length} sections)`;
      if (countEl) countEl.textContent = txt;
    }
    if (document.getElementById("funpairdl-panel")) return;
    panel = createPanel(freshParsed);
    document.body.appendChild(panel);

    // Single mode: items are injected after the skeleton lands in the DOM
    // so the auto-grouped layout is in place before probing kicks in.
    if (freshParsed.mode === "single") {
      populateSingleItems(panel, freshParsed);
    }

    // Trigger slide-in after DOM paint
    requestAnimationFrame(() => requestAnimationFrame(() => panel.classList.add("funpairdl-panel-open")));

    // Setup probing
    setupProbing(panel, freshParsed);

    // Collection mode events
    if (freshParsed.mode === "collection") {
      setupCollectionEvents(panel, freshParsed);
      // Grip-handle drag to move rows between sections.
      _enableDragToSection(panel, freshParsed);
    } else {
      _setupSingleSelectAll(panel);
      // Grip-handle drag to move items (and checked selections) between groups.
      _enableDragToGroup(panel, freshParsed);
      _scheduleWorkPlan(panel, freshParsed);
    }

    // Drag across checkboxes to (un)check a range at once (both modes).
    _enableDragSelect(panel);
    _wirePanelExtras(panel, freshParsed);

    // Close button — slide out
    panel.querySelector("#funpairdl-close").addEventListener("click", () => {
      panel.classList.remove("funpairdl-panel-open");
      setTimeout(() => { if (panel.parentNode) panel.remove(); }, 300);
    });

    // Send button
    panel.querySelector("#funpairdl-send").addEventListener("click", () => handleSend(panel, freshParsed));
  });

  document.body.appendChild(btn);
}

// ─── Lifecycle ───

// waitForContent() is re-entered on every SPA navigation. Keep a single live
// observer (disconnect the previous one first) with a 30 s timeout so
// listing/search pages that never grow a ".topic-post .cooked" don't keep a
// whole-body subtree observer running forever (audit [2]). On TOPIC pages the
// timeout re-arms itself a bounded number of rounds instead of giving up:
// Chromium throttles a background tab's JS timers to ~1 wake/s, so with many
// tabs loading at once the Discourse boot routinely outlasts a single 30 s
// window — the old one-shot timeout was the "button missing until I refresh"
// bug.
let _contentObserver = null;
let _contentObserverTimeout = null;
let _contentObserverRounds = 0;
const _CONTENT_OBSERVER_MAX_ROUNDS = 6; // ≥3 min foreground, longer throttled

function _stopContentObserver() {
  if (_contentObserver) {
    try { _contentObserver.disconnect(); } catch (e) {}
    _contentObserver = null;
  }
  if (_contentObserverTimeout) {
    clearTimeout(_contentObserverTimeout);
    _contentObserverTimeout = null;
  }
}

// Bounded retry ladder for the actual injection: ".topic-post .cooked" can
// appear before the post's links hydrate (heavy multi-tab load bursts), and
// the old single 800 ms shot then parsed an empty post and missed forever.
function _scheduleInject(attempt = 0) {
  const delays = [800, 2000, 5000, 10_000];
  if (attempt >= delays.length) return;
  setTimeout(() => {
    injectButton();
    if (!document.getElementById("funpairdl-send-btn")) _scheduleInject(attempt + 1);
  }, delays[attempt]);
}

function waitForContent() {
  _contentObserverRounds = 0;
  _armContentObserver();
}

function _armContentObserver() {
  _stopContentObserver();
  // Always arm the observer, even when content is already present: an SPA
  // navigation can briefly show stale posts that get torn down and rebuilt,
  // so an early-return-without-observer would lose the button permanently
  // (audit [2]). injectButton is idempotent (it no-ops when the button already
  // exists), so the observer and the immediate schedule below can't double-add.
  _contentObserver = new MutationObserver(() => {
    if (document.querySelector(".topic-post .cooked")) {
      _stopContentObserver();
      _scheduleInject();
    }
  });
  _contentObserver.observe(document.body, { childList: true, subtree: true });
  _contentObserverTimeout = setTimeout(() => {
    _stopContentObserver();
    _contentObserverRounds += 1;
    // Topic URL, still no button → the page just hasn't finished booting
    // (throttled background tab / heavy load) — keep watching, bounded.
    // Listing/search pages (no topic id) stop for good, as before.
    if (_currentTopicId() &&
        !document.getElementById("funpairdl-send-btn") &&
        _contentObserverRounds < _CONTENT_OBSERVER_MAX_ROUNDS) {
      _armContentObserver();
    }
  }, 30_000);
  // Content already on the page → also schedule the immediate injection.
  if (document.querySelector(".topic-post .cooked")) {
    _scheduleInject();
  }
}

// Host gate (audit [2]): only bootstrap on EroScripts — everything below
// registers observers/timers that must not run on pixeldrain/gofile/mega/...
if (_funpairdlHostAllowed()) {
  waitForContent();
  // Backstop for tabs whose observer rounds ran out while Chromium throttled
  // their boot in the background: the moment the user actually looks at the
  // tab (or the app's load-boost marks it visible), re-arm injection if the
  // button still isn't there. waitForContent() is idempotent and cheap.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (document.getElementById("funpairdl-send-btn")) return;
    waitForContent();
  });
}

// ─── Topic-list badges: opened / downloaded ───
//
// Every topic row on a list page (category, latest, search, "suggested
// topics") gets a badge from the backend's topic index: what was sent from
// that topic and how it went, or that it was merely opened. Topics sent
// before the index existed are matched by title. A topic page records a
// visit once per load.

const _TOPIC_MARK_DEBOUNCE_MS = 400;
const _TOPIC_MARK_BATCH = 200;
const _visitedNoted = new Set();
let _topicMarkTimer = null;
let _topicMarkBusy = false;

// Pure: badge for a topic's status. `rowVisited` is Discourse's own
// "visited" row class — a weaker "seen before" signal used when the index
// knows nothing.
function _topicBadge(st, rowVisited) {
  const state = (st && st.state) || "";
  if (state === "completed") {
    return st.by_title
      ? { text: "✓ 已下載(依標題)", cls: "by-title", title: "佇列或封存中有同名作品" }
      : { text: "✓ 已下載", cls: "completed", title: (st.names || []).join("\n") };
  }
  if (state === "downloading" || state === "queued" || state === "paused") {
    return { text: "⏳ 佇列中", cls: "active", title: (st.names || []).join("\n") };
  }
  if (state === "failed") {
    return { text: "✗ 下載失敗", cls: "failed", title: (st.names || []).join("\n") };
  }
  if (state === "deleted") {
    // In FunLib's recycle bin (_trash/): re-sending downloads it again.
    return { text: "🗑 已刪除", cls: "deleted", title: (st.names || []).join("\n") || "已從 FunLib 刪除" };
  }
  if (st && st.visited_at) {
    return { text: "👁 已開啟", cls: "visited", title: `開啟於 ${st.visited_at}` };
  }
  if (rowVisited) return { text: "👁 看過", cls: "visited", title: "論壇記錄為已讀" };
  return null;
}

function _topicRowTitleEl(row) {
  return row.querySelector(".main-link .title, a.title.raw-link, a.title");
}

function _applyTopicBadge(row, badge) {
  const old = row.querySelector(".funpairdl-topic-badge");
  if (old) old.remove();
  if (!badge) return;
  const anchor = _topicRowTitleEl(row);
  if (!anchor) return;
  const span = document.createElement("span");
  span.className = `funpairdl-topic-badge funpairdl-topic-badge--${badge.cls}`;
  span.textContent = badge.text;
  if (badge.title) span.title = badge.title;
  anchor.after(span);
}

async function _annotateTopicRows() {
  const rows = [...document.querySelectorAll("tr.topic-list-item[data-topic-id]")]
    .filter((r) => !r.dataset.funpairdlMarked)
    .slice(0, _TOPIC_MARK_BATCH);
  if (rows.length === 0) return;
  const topics = rows.map((r) => ({
    id: String(r.dataset.topicId),
    title: ((_topicRowTitleEl(r) || {}).textContent || "").trim(),
  }));
  rows.forEach((r) => { r.dataset.funpairdlMarked = "1"; });
  let resp = null;
  try { resp = await _sendMsg("topic-status", { topics }); } catch (e) { resp = null; }
  const map = (resp && resp.topics) || {};
  for (const row of rows) {
    const st = map[String(row.dataset.topicId)];
    _applyTopicBadge(row, _topicBadge(st, row.classList.contains("visited")));
  }
}

function _noteTopicVisit() {
  const tid = _currentTopicId();
  if (!tid || _visitedNoted.has(tid)) return;
  const title = getTopicTitle();
  if (!title) return;   // header not rendered yet — a later tick will catch it
  _visitedNoted.add(tid);
  _sendMsg("topic-visited", { id: tid, url: location.href, title }).catch(() => {});
}

async function _runTopicMarks() {
  if (_topicMarkBusy) return;
  _topicMarkBusy = true;
  try {
    _noteTopicVisit();
    if (document.querySelector("tr.topic-list-item[data-topic-id]")) await _annotateTopicRows();
  } finally {
    _topicMarkBusy = false;
  }
}

function _scheduleTopicMarks() {
  if (_topicMarkTimer) clearTimeout(_topicMarkTimer);
  _topicMarkTimer = setTimeout(() => { _topicMarkTimer = null; _runTopicMarks(); }, _TOPIC_MARK_DEBOUNCE_MS);
}

// Discourse renders lists progressively (infinite scroll, SPA swaps), so
// new rows keep arriving; one debounced observer covers them all.
function _setupTopicMarks() {
  new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.addedNodes && m.addedNodes.length) { _scheduleTopicMarks(); return; }
    }
  }).observe(document.documentElement, { subtree: true, childList: true });
  _scheduleTopicMarks();
}

if (_funpairdlHostAllowed()) _setupTopicMarks();

// ─── Scroll position restoration for Discourse SPA navigation ───

// Singleton URL watcher: registered exactly once at load (host-gated); SPA
// navigations re-enter waitForContent(), which manages its own observer.
function _setupSpaWatcher() {
  const _scrollPositions = {};

  let lastUrl = location.href;
  new MutationObserver(() => {
    if (location.href !== lastUrl) {
      // Save scroll position before navigating away
      _scrollPositions[lastUrl] = window.scrollY;

      const prevUrl = lastUrl;
      lastUrl = location.href;

      const oldBtn = document.getElementById("funpairdl-send-btn");
      if (oldBtn) oldBtn.remove();
      // Don't remove the sidebar panel on SPA navigation — it causes
      // the "sudden close" problem. The user can close it manually.
      waitForContent();
      _scheduleTopicMarks();

      // Restore scroll position if returning to a previously visited page
      if (_scrollPositions[lastUrl] !== undefined) {
        const savedY = _scrollPositions[lastUrl];
        // Discourse renders content async, wait for DOM to settle
        const tryRestore = (attempts) => {
          if (attempts <= 0) return;
          requestAnimationFrame(() => {
            if (document.body.scrollHeight > savedY) {
              window.scrollTo(0, savedY);
            } else {
              setTimeout(() => tryRestore(attempts - 1), 100);
            }
          });
        };
        setTimeout(() => tryRestore(15), 200);
      }
    }
  }).observe(document, { subtree: true, childList: true });
}

if (_funpairdlHostAllowed()) _setupSpaWatcher();

// ─── Auto re-login when Discourse detects session expiry ───
// Discourse shows a modal dialog when the server invalidates the session
// (via MessageBus). We detect this and automatically re-login using saved
// credentials, then reload the page — preserving the user's position.

(function setupAutoRelogin() {
  // Only run on EroScripts in the embedded browser
  if (!_funpairdlHostAllowed()) return;
  if (typeof location === "undefined" || !location.hostname ||
      !(location.hostname === "eroscripts.com" || location.hostname.endsWith(".eroscripts.com"))) return;
  if (!window.funpairdlBridge && typeof qt === "undefined") return;

  const SCROLL_KEY_PREFIX = "funpairdl_scroll_";
  const RESTORE_KEY = "funpairdl_scroll_restore";

  // ── Continuously save scroll position while browsing ──
  // This captures the REAL position before logout occurs.
  // The error page ("page doesn't exist") has scrollY ≈ 0, so we
  // must save while content is still visible.
  let _scrollSaveTimer = null;
  window.addEventListener("scroll", () => {
    if (_scrollSaveTimer) return;
    _scrollSaveTimer = setTimeout(() => {
      _scrollSaveTimer = null;
      // Only save when page has real content (not an error/login page)
      if (document.querySelector(".topic-post, .topic-body, .topic-list")) {
        sessionStorage.setItem(SCROLL_KEY_PREFIX + location.pathname, JSON.stringify({
          url: location.href,
          scrollY: window.scrollY,
          time: Date.now(),
        }));
      }
    }, 1500);
  }, { passive: true });

  // Stage the last-known-good scroll position into RESTORE_KEY so that whichever
  // path triggers the reload — the leader after logging in, OR a follower after
  // it sees the leader's done-marker — restores the user's place. Uses the
  // position saved while content was visible, not the current one (which may be
  // 0 on an error/login page).
  function _stageScrollRestore() {
    try {
      let scrollY = 0;
      const lastGood = sessionStorage.getItem(SCROLL_KEY_PREFIX + location.pathname);
      if (lastGood) {
        const parsed = JSON.parse(lastGood);
        scrollY = parsed.scrollY || 0;
      }
      sessionStorage.setItem(RESTORE_KEY, JSON.stringify({
        url: location.href,
        scrollY,
      }));
    } catch (_) {}
  }

  let _reloginInProgress = false;

  // ── Cross-tab relogin coordination (audit [2d]) ──
  // Every tab polls session state, so on expiry N tabs would each race their
  // own CSRF + POST /session (token-rotation lockout risk) and then reload
  // simultaneously — an N-tab full-Discourse-load storm. A localStorage
  // leader lock elects ONE tab to do the login; the others wait for the
  // done-marker and reload after a randomized 2–8 s stagger.
  const RELOGIN_LOCK_KEY = "fpdl_relogin_lock";
  const RELOGIN_DONE_KEY = "fpdl_relogin_done";
  const RELOGIN_LOCK_STALE_MS = 90_000; // lock older than this is up for grabs
  const RELOGIN_DONE_FRESH_MS = 30_000; // done-marker newer than this → just reload

  // True when another tab re-logged in within the last RELOGIN_DONE_FRESH_MS —
  // in that case this tab should reload, not POST /session again.
  function _reloginDoneFresh() {
    try {
      const doneTs = parseInt(localStorage.getItem(RELOGIN_DONE_KEY) || "0", 10) || 0;
      return !!doneTs && (Date.now() - doneTs) < RELOGIN_DONE_FRESH_MS;
    } catch (e) { return false; }
  }

  // localStorage.setItem propagates to other tabs asynchronously, so a bare
  // read-then-write lets two tabs racing inside that window both "acquire" and
  // each POST /session (token-rotation lockout). Instead write a UNIQUE token,
  // let the write settle, then read back: we are the leader only if the stored
  // value is still our token (a racing tab that wrote last would have replaced
  // it, and its own read-back would then see ours — exactly one wins).
  async function _tryAcquireReloginLock() {
    try {
      const now = Date.now();
      const ts = parseInt(localStorage.getItem(RELOGIN_LOCK_KEY) || "0", 10) || 0;
      if (ts && now - ts < RELOGIN_LOCK_STALE_MS) return false; // live leader exists
      const token = `${now}:${Math.random().toString(36).slice(2)}`;
      localStorage.setItem(RELOGIN_LOCK_KEY, token);
      await new Promise((r) => setTimeout(r, 250));
      let stored = null;
      try { stored = localStorage.getItem(RELOGIN_LOCK_KEY); } catch (e) { return true; }
      return stored === token;
    } catch (e) { return true; } // localStorage unavailable → act alone
  }

  function _releaseReloginLock() {
    try { localStorage.removeItem(RELOGIN_LOCK_KEY); } catch (e) {}
  }

  // Follower path: wait for the leader tab to write the done-marker, then
  // reload after a random 2–8 s delay. If the leader dies (lock goes stale
  // with no done-marker), re-arm so the periodic check can elect a new one.
  function _waitForLeaderRelogin() {
    const started = Date.now();
    let poll = null;
    let onStorage = null;
    function cleanup() {
      if (poll) clearInterval(poll);
      if (onStorage) window.removeEventListener("storage", onStorage);
      poll = null;
      onStorage = null;
    }
    function checkDone() {
      let doneTs = 0;
      try { doneTs = parseInt(localStorage.getItem(RELOGIN_DONE_KEY) || "0", 10) || 0; } catch (e) {}
      if (doneTs >= started - 5_000) {
        cleanup();
        // Preserve this tab's scroll position across its own reload, just like
        // the leader path does — otherwise follower tabs jump to the top.
        _stageScrollRestore();
        const delay = 2_000 + Math.random() * 6_000;
        console.log(`FunPairDL: Leader tab re-logged in — reloading in ${Math.round(delay / 1000)}s`);
        setTimeout(() => location.reload(), delay);
        return;
      }
      if (Date.now() - started > RELOGIN_LOCK_STALE_MS) {
        cleanup();
        _reloginInProgress = false; // leader died — allow a fresh attempt
      }
    }
    onStorage = (e) => { if (e.key === RELOGIN_DONE_KEY) checkDone(); };
    window.addEventListener("storage", onStorage);
    poll = setInterval(checkDone, 5_000);
    checkDone();
  }

  async function _attemptRelogin() {
    if (_reloginInProgress) return;
    _reloginInProgress = true;

    // Another tab already re-logged in moments ago — don't POST /session again
    // (a stale /session/current.json can still read 404 right after). Just
    // restore scroll and reload to pick up the freshly-restored session.
    if (_reloginDoneFresh()) {
      _stageScrollRestore();
      const delay = 2_000 + Math.random() * 6_000;
      setTimeout(() => location.reload(), delay);
      return;
    }

    // Leader election: only one tab app-wide performs the actual login.
    if (!(await _tryAcquireReloginLock())) {
      _waitForLeaderRelogin();
      return;
    }

    try {
      const creds = await _sendMsg("get-ero-credentials", {});
      if (!creds || !creds.username || !creds.password) {
        console.log("FunPairDL: No EroScripts credentials configured, skip auto-login");
        _releaseReloginLock();
        _reloginInProgress = false;
        return;
      }

      console.log("FunPairDL: Session expired — attempting auto re-login...");

      // Step 1: Get CSRF token
      const csrfResp = await fetch("/session/csrf", { credentials: "same-origin" });
      const csrfData = await csrfResp.json();
      const csrf = csrfData.csrf;
      if (!csrf) throw new Error("No CSRF token");

      // Step 2: Login via Discourse API
      const loginResp = await fetch("/session", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "X-CSRF-Token": csrf,
        },
        body: `login=${encodeURIComponent(creds.username)}&password=${encodeURIComponent(creds.password)}`,
      });

      const loginData = await loginResp.json();
      if (loginData.error) {
        console.error("FunPairDL: Auto-login failed:", loginData.error);
        _releaseReloginLock();
        _reloginInProgress = false;
        return;
      }

      console.log("FunPairDL: Auto re-login successful, reloading...");

      // Tell the follower tabs the session is fixed (they reload staggered),
      // then give up leadership before our own reload.
      try { localStorage.setItem(RELOGIN_DONE_KEY, String(Date.now())); } catch (e) {}
      _releaseReloginLock();

      // Stage the last-known-good scroll position (shared with the follower
      // path) so the reload lands the user back where they were.
      _stageScrollRestore();
      location.reload();
    } catch (e) {
      console.error("FunPairDL: Auto re-login error:", e);
      _releaseReloginLock();
      _reloginInProgress = false;
    }
  }

  // Restore scroll position after auto-login reload
  try {
    const saved = sessionStorage.getItem(RESTORE_KEY);
    if (saved) {
      sessionStorage.removeItem(RESTORE_KEY);
      const { url, scrollY } = JSON.parse(saved);
      if (url === location.href && scrollY > 0) {
        const tryRestore = (attempts) => {
          if (attempts <= 0) return;
          requestAnimationFrame(() => {
            if (document.body.scrollHeight > scrollY) {
              window.scrollTo(0, scrollY);
            } else {
              setTimeout(() => tryRestore(attempts - 1), 150);
            }
          });
        };
        // Wait longer for content to load after login (Discourse needs time)
        setTimeout(() => tryRestore(30), 500);
      }
    }
  } catch (_) {}

  // ── Login status check (reusable) ──
  async function _checkAndRelogin() {
    if (_reloginInProgress) return;
    try {
      const resp = await fetch("/session/current.json", {
        credentials: "same-origin",
        headers: { "Accept": "application/json" },
      });
      if (resp.status === 404 || resp.status === 403) {
        console.log("FunPairDL: Not logged in — triggering auto re-login");
        _attemptRelogin();
      }
    } catch (_) {}
  }

  // Detection method 1: Immediate check on page load.
  // Catches: page reload after logout dismiss, direct navigation while logged out.
  setTimeout(_checkAndRelogin, 3000);

  // Detection method 2: Observe DOM for Discourse logout dialog.
  // Catches: mid-session logout via MessageBus (before user clicks dismiss).
  const _dialogObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        // Cheap structural check FIRST — node.textContent serializes the
        // whole inserted subtree, and Discourse inserts entire posts on every
        // scroll cloak/uncloak burst (audit [2]).
        const isDialog =
          node.classList.contains("dialog-body") ||
          node.classList.contains("bootbox") ||
          node.classList.contains("modal-body") ||
          !!node.querySelector?.(".dialog-body, .bootbox-body, .modal-body");
        if (!isDialog) continue;
        const text = node.textContent || "";
        if (/logged?\s*out|log\s*in.*again|session.*expired/i.test(text)) {
          console.log("FunPairDL: Detected logout dialog");
          _attemptRelogin();
          return;
        }
      }
    }
  });
  _dialogObserver.observe(document.body, { childList: true, subtree: true });

  // Detection method 3: Periodic check (every 60 seconds).
  setInterval(_checkAndRelogin, 60_000);
})();
