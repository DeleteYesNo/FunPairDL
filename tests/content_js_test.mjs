// Regression tests for the pure helper functions in extension/content.js.
//
// content.js is injected as a plain script (not a module), so we can't import
// it. Instead we load its source into a vm context with stubbed browser
// globals — enough for the top-level bootstrap (observers, timers) to run
// without throwing — then exercise the pure functions it defines.
//
// Run directly (`node tests/content_js_test.mjs`) or via test_content_js.py.
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, "..", "extension", "content.js"), "utf8");

// Minimal DOM/browser stubs so the bootstrap code at load time is a no-op.
const noop = () => {};
const fakeEl = {
  style: {}, classList: { add: noop, remove: noop, contains: () => false },
  addEventListener: noop, appendChild: noop, setAttribute: noop,
  querySelector: () => null, querySelectorAll: () => [],
  textContent: "", dataset: {},
};
const document = {
  querySelector: () => null, querySelectorAll: () => [], getElementById: () => null,
  createElement: () => ({ ...fakeEl }), body: { ...fakeEl },
  addEventListener: noop, createTreeWalker: () => ({ nextNode: () => null, currentNode: null }),
  title: "", readyState: "complete",
};
const ctx = {
  document, window: { addEventListener: noop },
  location: { pathname: "/", href: "", hostname: "discuss.eroscripts.com" },
  MutationObserver: class { observe() {} disconnect() {} },
  setTimeout: () => 0, setInterval: () => 0, clearTimeout: noop, clearInterval: noop,
  fetch: () => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }),
  console, URL, qt: undefined,
  Node: { DOCUMENT_POSITION_FOLLOWING: 4 }, NodeFilter: { SHOW_ELEMENT: 1 },
  HTMLElement: class {},
};
vm.createContext(ctx);
vm.runInContext(src, ctx, { filename: "content.js" });

let failures = 0;
function check(label, got, want) {
  const ok = got === want;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`);
}

// ── isNonVideoPath: Twitter/X profile vs tweet, and host profile paths ──
check("x.com profile is non-video", ctx.isNonVideoPath("https://x.com/SomeArtist"), true);
check("twitter profile is non-video", ctx.isNonVideoPath("https://twitter.com/SomeArtist"), true);
check("x.com /status/ tweet is a video", ctx.isNonVideoPath("https://x.com/u/status/123"), false);
check("pixeldrain file is a video path", ctx.isNonVideoPath("https://pixeldrain.com/u/abc123"), false);
check("pornhub model page is non-video", ctx.isNonVideoPath("https://pornhub.com/model/foo"), true);

// ── Alt names: a hash or Main's own file name is no label ──
check("hash name", ctx._isHashName("7d1c0e5b9a2f48c6b3e1d0a9f8e7c6b5"), true);
check("a title is no hash", ctx._isHashName("Demo Knight Remake"), false);
{
  const parsed = { scripts: [
    { filename: "0f3e9a7c21b84d5e6f708192a3b4c5d6.funscript", autoGroup: "Main" },
    { filename: "0f3e9a7c21b84d5e6f708192a3b4c5d6.funscript", autoGroup: "Alt 1" },
    { filename: "Sample Work (Soft).funscript", autoGroup: "Alt 2" },
  ] };
  check("alt name: Main's own hash name is none", ctx._deriveAltDisplayName(parsed, "Alt 1"), "");
  check("alt name: a real name stays", ctx._deriveAltDisplayName(parsed, "Alt 2") !== "", true);
}

// ── a folder of other works: its loose files go too ──
check("stray pack: audio of an all-other-works folder is dropped",
  ctx._strayPackExtras(["A.mp4", "B.mp4", "A.funscript", "song.wav"], [true, true]).join(","), "song.wav");
check("stray pack: a folder with a video of the post keeps its files",
  ctx._strayPackExtras(["A.mp4", "B.mp4", "cover.jpg"], [true, false]).length, 0);
{
  // a creator's archive linked from one work's post: the other works'
  // scripts and covers stay home, the post's own work keeps its files
  const out = { "demo-cowgirl_1080p.mp4": true, "Rina Sample Orange_1080p.mp4": true, "lumi-meets-monsters_720p.mp4": false };
  const names = ["demo-cowgirl_1080p.funscript", "Rina Sample Orange_1080p_Heatmap.jpg", "rina sample.jpg",
                 "demo-cowgirl_1080p.ofsp", "Lumi Meets Monsters_720p.funscript", "lumi-meets-monsters_720p.mp4", "readme.txt"];
  check("archive: the other works' scripts and covers are left out",
    ctx._otherWorksFiles(names, out).join(","),
    "demo-cowgirl_1080p.funscript,Rina Sample Orange_1080p_Heatmap.jpg,rina sample.jpg,demo-cowgirl_1080p.ofsp");
}
{
  // an archive (most videos another work's): a script naming none of its
  // videos is another work's too; the post's own work keeps its files
  const out = { "a.mp4": true, "Hana-mira nude studio.mp4": true, "nova.mp4": true,
                "lumi-meets-monsters_720p.mp4": false };
  check("archive: scripts naming no video of it are left out",
    ctx._otherWorksFiles(["mira caught focus.funscript", "Lumi Meets Monsters_720p.funscript",
                          "Lumi soft.funscript", "notes.txt"], out).join(","),
    "mira caught focus.funscript,notes.txt");
  // two videos, one a preview: a script with another name is still the post's
  check("not an archive: an unmatched script stays",
    ctx._otherWorksFiles(["My Script v2.funscript"], { "Work_4k.mp4": false, "preview.mp4": true }).length, 0);
}

// ── extractLinksFromElement: a known host's profile is no unknown video page ──
{
  const anchors = (hrefs) => ({
    querySelectorAll: (sel) => sel === "a[href]"
      ? hrefs.map(([href, text]) => ({ getAttribute: () => href, textContent: text, closest: () => null }))
      : [],
  });
  const got = ctx.extractLinksFromElement(anchors([
    ["https://www.pornhub.com/model/somecreator/videos", "PH"],
    ["https://www.pornhub.com/view_video.php?viewkey=abc123", "video"],
  ]), true).videos.map((v) => v.url);
  check("links: a host's /model/<x>/videos credit is not a video", got.includes("https://www.pornhub.com/model/somecreator/videos"), false);
  check("links: the host's video page still is", got.includes("https://www.pornhub.com/view_video.php?viewkey=abc123"), true);
}

// ── a reply's quote card of another topic offers none of its links ──
{
  const removed = [];
  const copy = { querySelectorAll: (sel) => sel === "aside.quote" ? [{ remove: () => removed.push(1) }] : [] };
  const quoting = { querySelector: (sel) => sel === "aside.quote" ? {} : null, cloneNode: () => copy };
  check("quote: parsed from a copy", ctx._unquoted(quoting), copy);
  check("quote: the quote card is gone from it", removed.length, 1);
  const plain = { querySelector: () => null, cloneNode: () => { throw new Error("no copy needed"); } };
  check("quote: a post without one is parsed as it is", ctx._unquoted(plain), plain);
}

// ── extractLinksFromElement: an AIRscripts share page is the post's script ──
{
  const anchors = (hrefs) => ({
    querySelectorAll: (sel) => sel === "a[href]"
      ? hrefs.map(([href, text]) => ({ getAttribute: () => href, textContent: text, closest: () => null }))
      : [],
  });
  const got = ctx.extractLinksFromElement(anchors([
    ["https://airscripts.fun/s/AbC123xyz", "1234567.funscript: free, quick download on AIRscripts (no sign-up)"],
    ["https://airscripts.fun/b/robot-girls", "Robot Girls"],
    ["https://r-34.xyz/post/1234567", ""],
  ]), true);
  check("airscripts: the share link is a script", got.scripts.map((s) => s.url).join(), "https://airscripts.fun/s/AbC123xyz");
  check("airscripts: named by the link text", got.scripts[0] && got.scripts[0].filename, "1234567.funscript");
  check("airscripts: no video row for it", got.videos.some((v) => v.url.includes("airscripts")), false);
}

// ── detectAxis: only known axes are axes; other dot-words belong to the name ──
check("axis: raw suffix is the main script", ctx.detectAxis("Title ver.!!.raw.funscript"), "main");
check("axis: raw + pitch → pitch", ctx.detectAxis("Title ver.!!.raw.pitch.funscript"), "pitch");
check("axis: raw + surge → surge", ctx.detectAxis("Title ver.!!.raw.surge.funscript"), "surge");
check("axis: plain name is main", ctx.detectAxis("Title.funscript"), "main");
check("axis: a browser's (1) numbering is no part of the axis", ctx.detectAxis("Title 1.twist(1).funscript"), "twist");
check("axis: known axis, any case", ctx.detectAxis("Title.Roll.funscript"), "roll");
check("axis: erodeck code", ctx.detectAxis("Title.R2.funscript"), "r2");
check("axis: L0 is main", ctx.detectAxis("Title.L0.funscript"), "main");
check("axis: L0 with a trailing qualifier is main", ctx.detectAxis("Title.L0.max.funscript"), "main");
check("axis: stroke is main", ctx.detectAxis("Title.stroke.funscript"), "main");
check("axis: word axis with glued qualifier keeps its spelling", ctx.detectAxis("Title.suckManual.funscript"), "suckManual");
check("axis: word axis with separator qualifier", ctx.detectAxis("Title.twist_v2.funscript"), "twist_v2");
check("axis: stroke with qualifier is still main", ctx.detectAxis("Title.strokeSoft.funscript"), "main");
check("axis: a plain word that merely starts with an axis is not one", ctx.detectAxis("Title.rolling.funscript"), "main");
check("axis: unrelated word is main", ctx.detectAxis("Title.manual.funscript"), "main");
// ".v2" is the erodeck valve axis code, which the backend maps the same way.
check("axis: erodeck v2 code is the valve axis", ctx.detectAxis("Title.v2.funscript"), "v2");

// ── _isScriptFilename ──
check("funscript ext", ctx._isScriptFilename("Script Demo 01_2026.funscript"), true);
check("funscript ext (mixed case)", ctx._isScriptFilename("X.FunScript"), true);
check("mp4 is not a script", ctx._isScriptFilename("Robin Mock - Wild.mp4"), false);
check("empty is not a script", ctx._isScriptFilename(""), false);

// ── _isGenericSectionName: decorated/plain generic vs real work names ──
check("decorated ༺Downloads is generic", ctx._isGenericSectionName("༺Downloads"), true);
check("Video link is generic", ctx._isGenericSectionName("Video link"), true);
check("Funscript file is generic", ctx._isGenericSectionName("Funscript file"), true);
check("resolution 1080p is generic", ctx._isGenericSectionName("1080p"), true);
check("Remake is generic", ctx._isGenericSectionName("Remake"), true);
check("real work name is NOT generic",
  ctx._isGenericSectionName("Robin Mock - Wild demo clip one"), false);
check("decorated real name is NOT generic", ctx._isGenericSectionName("༺༻ Tuna Meal ༺༻"), false);

// ── cleanScriptName: strip Discourse size annotation + leading glyphs ──
const U = "https://eroscripts-discourse.eroscripts.com/original/4X/d/d/c/abcdef.funscript";
check("strips trailing size + leading glyph",
  ctx.cleanScriptName("sample-rope-demo-work.funscript? (27.2 KB)", U), "sample-rope-demo-work.funscript");
check("keeps axis suffix, drops size",
  ctx.cleanScriptName("name.twist.funscript (1.3 MB)", U), "name.twist.funscript");
check("keeps author brackets",
  ctx.cleanScriptName("[Author] Title.funscript (800 B)", U), "[Author] Title.funscript");
check("keeps CJK + fullwidth brackets",
  ctx.cleanScriptName("【multi】示例.funscript (12.0 KB)", U), "【multi】示例.funscript");
check("clean name passes through", ctx.cleanScriptName("clean-name.funscript", U), "clean-name.funscript");
check("empty falls back to URL basename", ctx.cleanScriptName("", U), "abcdef.funscript");

// ── _isVideoLinkHeadingText: which OP headings mark the video section ──
check("'Video Link' heading", ctx._isVideoLinkHeadingText("Video Link"), true);
check("'Video Link' with emoji-stripped text", ctx._isVideoLinkHeadingText(" Video Link "), true);
check("'Video' heading", ctx._isVideoLinkHeadingText("Video"), true);
check("'Video Download' heading", ctx._isVideoLinkHeadingText("Video Download"), true);
check("'Script' heading is not video", ctx._isVideoLinkHeadingText("Script"), false);
check("'Information' heading is not video", ctx._isVideoLinkHeadingText("Information"), false);

// ── _isOfferableVideoHost: unknown-host links that may be offered ──
check("artist site artist-example is offerable",
  ctx._isOfferableVideoHost("https://artist-example.com/samplework/"), true);
check("generic artist site is offerable",
  ctx._isOfferableVideoHost("https://someartistsite.net/work/123"), true);
check("patreon is not a video", ctx._isOfferableVideoHost("https://www.patreon.com/Kotarou3990"), false);
check("discord is not a video", ctx._isOfferableVideoHost("https://discord.gg/abc"), false);
check("ad/affiliate link is not a video",
  ctx._isOfferableVideoHost("https://offers.feeliate.com/?lp=22&offer=1"), false);
check("eroscripts internal is not offered",
  ctx._isOfferableVideoHost("https://discuss.eroscripts.com/t/foo/123"), false);
check("known host handled elsewhere, not re-offered",
  ctx._isOfferableVideoHost("https://www.iwara.tv/video/abc/slug"), false);
check("funscript asset is not a video",
  ctx._isOfferableVideoHost("https://cdn.example.com/x.funscript"), false);
check("x.com profile is not a video", ctx._isOfferableVideoHost("https://x.com/SomeArtist"), false);
check("non-http scheme is not a video", ctx._isOfferableVideoHost("ftp://foo/bar.mp4"), false);

// ── escapeAttr: full attribute escaping, double quotes included ──
check("escapeAttr escapes double quotes", ctx.escapeAttr('a"b'), "a&quot;b");
check("escapeAttr escapes amp/quote/lt/gt",
  ctx.escapeAttr('<a href="x">&'), "&lt;a href=&quot;x&quot;&gt;&amp;");
check("escapeAttr null-safe", ctx.escapeAttr(null), "");
check("escapeAttr undefined-safe", ctx.escapeAttr(undefined), "");
check("escapeAttr passes clean names through",
  ctx.escapeAttr("Robin Mock - Wild.mp4"), "Robin Mock - Wild.mp4");

// ── probe cache + throttle: module-level reuse, size recording ──
let probeCalls = 0;
ctx.window.funpairdlBridge = {
  sendMessage: (type, data) => {
    if (type === "probe-url") {
      probeCalls++;
      if (data.url.includes("fail")) return Promise.resolve({ success: false });
      return Promise.resolve({
        success: true, size: 4096, filename: "vid.mp4",
        files: [{ url: "https://host/bundle/f1", size: 111, name: "f1.mp4" }],
      });
    }
    return Promise.resolve({});
  },
};
const r1 = await ctx.probeUrl("https://example.com/video");
const r2 = await ctx.probeUrl("https://example.com/video");
check("probe returns backend result", r1 && r1.size, 4096);
check("second probe served from module cache", probeCalls, 1);
check("cached probe returns same result object", r2 === r1, true);
check("probe size recorded for send-pair sizes",
  ctx._probedSizeFor("https://example.com/video", "https://example.com/video"), 4096);
check("bundle member size recorded",
  ctx._probedSizeFor("https://host/bundle/f1", "https://host/bundle/f1"), 111);
check("unknown url size is 0", ctx._probedSizeFor("https://nope", "https://nope"), 0);
await ctx.probeUrl("https://example.com/fail");
await ctx.probeUrl("https://example.com/fail");
check("failed probes are not cached (retried)", probeCalls, 3);

// ── send-pair payload contract: per-group / top-level "sizes" ──
let sentPayload = null;
ctx.window.funpairdlBridge.sendMessage = (type, data) => {
  if (type === "send-pair") { sentPayload = data; return Promise.resolve({ success: true }); }
  return Promise.resolve({});
};
await ctx.sendPairToServer({
  title: "T", preferredResolution: "best",
  groups: [{ name: "Main", videoUrls: ["https://v"], scriptUrls: [], sizes: { "https://v": 42 } }],
});
check("grouped payload group carries sizes",
  JSON.stringify(sentPayload.groups[0].sizes), '{"https://v":42}');
check("grouped payload keeps video_urls",
  JSON.stringify(sentPayload.groups[0].video_urls), '["https://v"]');
await ctx.sendPairToServer({
  title: "T2", videoUrls: ["https://v2"], scriptUrls: [], sizes: { "https://v2": 7 },
});
check("flat payload carries top-level sizes",
  JSON.stringify(sentPayload.sizes), '{"https://v2":7}');

// ── host gate: foreign hosts register nothing, eroscripts bootstraps,
//    and pure helpers stay defined either way ──
function makeCtx(hostname) {
  let observeCalls = 0;
  const c = {
    document: { ...document },
    window: { addEventListener: noop },
    location: { pathname: "/", href: "", hostname },
    MutationObserver: class {
      observe() { observeCalls++; }
      disconnect() {}
    },
    setTimeout: () => 0, setInterval: () => 0, clearTimeout: noop, clearInterval: noop,
    fetch: () => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }),
    console, URL, qt: undefined,
    Node: { DOCUMENT_POSITION_FOLLOWING: 4 }, NodeFilter: { SHOW_ELEMENT: 1 },
    HTMLElement: class {},
  };
  c._observeCalls = () => observeCalls;
  return c;
}

const gatedCtx = makeCtx("pixeldrain.com");
vm.createContext(gatedCtx);
vm.runInContext(src, gatedCtx, { filename: "content.js" });
check("host gate rejects foreign host", gatedCtx._funpairdlHostAllowed(), false);
check("no observers registered on foreign host", gatedCtx._observeCalls(), 0);
check("pure helpers still defined under gate", typeof gatedCtx.cleanScriptName, "function");
check("escapeAttr still defined under gate", typeof gatedCtx.escapeAttr, "function");

const eroCtx = makeCtx("discuss.eroscripts.com");
vm.createContext(eroCtx);
vm.runInContext(src, eroCtx, { filename: "content.js" });
check("host gate allows eroscripts subdomain", eroCtx._funpairdlHostAllowed(), true);
check("observers registered on eroscripts", eroCtx._observeCalls() > 0, true);
check("main stub context passes host gate", ctx._funpairdlHostAllowed(), true);

// ── batch overlay exports ──
check("batch open exported", typeof ctx.window.funpairdlBatchOpen, "function");
check("batch open exported on foreign host", typeof gatedCtx.window.funpairdlBatchOpen, "function");
check("batch open gated on foreign host",
  gatedCtx.window.funpairdlBatchOpen(["https://discuss.eroscripts.com/t/x/1"]),
  "not_eroscripts");

// ── _topicIdFromUrl ──
check("topic id from url", ctx._topicIdFromUrl("https://discuss.eroscripts.com/t/some-slug/12345"), "12345");
check("topic id from post-anchor url", ctx._topicIdFromUrl("https://discuss.eroscripts.com/t/some-slug/12345/3"), "12345");
check("topic id null on listing", ctx._topicIdFromUrl("https://discuss.eroscripts.com/latest"), null);
check("topic id null on blank", ctx._topicIdFromUrl("about:blank"), null);

// ── batch selection persistence key ──
check("sel key from topic url",
  ctx._batchSelKey("https://discuss.eroscripts.com/t/some-slug/777/2"), "fpdl_batch_sel2_777");
check("sel key null for non-topic", ctx._batchSelKey("https://discuss.eroscripts.com/latest"), null);

// ── probe cache TTL: entries older than 30 min are re-probed ──
// Uses a fresh context with an injected, mutable-clock Date so we can jump
// past the TTL without touching wall-clock time.
let _clock = 1_000_000;
let ttlProbeCalls = 0;
const ttlCtx = {
  document: { ...document },
  window: {
    addEventListener: noop,
    funpairdlBridge: {
      sendMessage: (type) => {
        if (type === "probe-url") {
          ttlProbeCalls++;
          return Promise.resolve({ success: true, size: 2048, filename: "x.mp4" });
        }
        return Promise.resolve({});
      },
    },
  },
  location: { pathname: "/", href: "", hostname: "discuss.eroscripts.com" },
  MutationObserver: class { observe() {} disconnect() {} },
  setTimeout: () => 0, setInterval: () => 0, clearTimeout: noop, clearInterval: noop,
  fetch: () => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }),
  console, URL, qt: undefined,
  Node: { DOCUMENT_POSITION_FOLLOWING: 4 }, NodeFilter: { SHOW_ELEMENT: 1 },
  HTMLElement: class {},
  Date: { now: () => _clock },
};
vm.createContext(ttlCtx);
vm.runInContext(src, ttlCtx, { filename: "content.js" });
await ttlCtx.probeUrl("https://example.com/ttl");
check("ttl: size cached while fresh",
  ttlCtx._probedSizeFor("https://example.com/ttl", "https://example.com/ttl"), 2048);
await ttlCtx.probeUrl("https://example.com/ttl");
check("ttl: fresh probe served from cache", ttlProbeCalls, 1);
_clock += 31 * 60 * 1000; // jump past the 30-minute TTL
check("ttl: stale size entry reads 0",
  ttlCtx._probedSizeFor("https://example.com/ttl", "https://example.com/ttl"), 0);
await ttlCtx.probeUrl("https://example.com/ttl");
check("ttl: stale cache triggers re-probe", ttlProbeCalls, 2);

// ── e621 post pages are known video hosts (label + priority) ──
check("e621 label", ctx.getVideoLabel("https://e621.net/posts/1234567?q=someartist"), "e621");
check("e926 label", ctx.getVideoLabel("https://e926.net/posts/1"), "e621");
check("e621 priority is a known-host tier", ctx.getVideoPriority("https://e621.net/posts/1234567", false), 7);
check("e621 comment priority", ctx.getVideoPriority("https://e621.net/posts/1234567", true), 7.5);
check("e621 post is not a non-video path", ctx.isNonVideoPath("https://e621.net/posts/1234567"), false);

// ── _distributeOrphanScripts: generic "Script" section feeds work sections ──
{
  const sec = (name, videos, scripts) => ({
    name,
    videos: videos.map((u) => ({ url: u, label: "e621", source: "OP", priority: 7 })),
    scripts: scripts.map((f) => ({ url: `https://forum.example/${f}`, filename: f, source: "OP", axis: "main" })),
  });
  const parsedSecs = ctx._distributeOrphanScripts([
    sec("Alpha’s practice / Alpha’s calm practice", ["https://e621.net/posts/1"], []),
    sec("Alpha says hello there / AlphaVR", ["https://e621.net/posts/2"], []),
    sec("Alpha’s practice with the coach. / AlphaDoggy", ["https://e621.net/posts/3"], []),
    sec("Script", [], [
      "Alpha’s_Calm_PracticeVR(8K-H265@60fps).funscript",
      "AlphaVR(8K-HEVC@60fps).funscript",
      "AlphaDoggyVR(8K-H265@60fps).funscript",
      "Alpha_longer.funscript",
      "AlphaDoggy_longer.funscript",
    ]),
  ]);
  const names = (s) => s.scripts.map((x) => x.filename);
  check("orphan: section 1 gets its VR script", names(parsedSecs[0])[0], "Alpha’s_Calm_PracticeVR(8K-H265@60fps).funscript");
  check("orphan: section 2 gets the exact-name script", names(parsedSecs[1]).join("|"), "AlphaVR(8K-HEVC@60fps).funscript");
  check("orphan: section 3 gets both of its scripts", names(parsedSecs[2]).join("|"),
    "AlphaDoggyVR(8K-H265@60fps).funscript|AlphaDoggy_longer.funscript");
  check("orphan: series-name-only script stays behind", names(parsedSecs[3]).join("|"), "Alpha_longer.funscript");
  check("orphan: donor keeps its name", parsedSecs[3].name, "Script");

  // A donor that empties out disappears.
  const emptied = ctx._distributeOrphanScripts([
    sec("Delta [AuthX]", ["https://e621.net/posts/4"], []),
    sec("Gamma [AuthX]", ["https://e621.net/posts/5"], []),
    sec("Downloads", [], ["Delta_multi.funscript", "gamma.roll.funscript"]),
  ]);
  check("orphan: word match routes by unique heading word", emptied.length, 2);
  check("orphan: Delta script under Delta", names(emptied[0]).join("|"), "Delta_multi.funscript");
  check("orphan: axis-suffixed Gamma script under Gamma", names(emptied[1]).join("|"), "gamma.roll.funscript");

  // Never touch: one video section (single mode anyway), a named
  // script-only section (its own work), or an ambiguous script.
  const untouched = ctx._distributeOrphanScripts([
    sec("Alpha Part 1", ["https://e621.net/posts/6"], []),
    sec("Alpha Part 2", ["https://e621.net/posts/7"], []),
    sec("Bonus work", [], ["Alpha_Part_1.funscript"]),
    sec("Scripts", [], ["Alpha.funscript"]),
  ]);
  check("orphan: named script section is left alone", names(untouched[2]).join("|"), "Alpha_Part_1.funscript");
  check("orphan: ambiguous script (shared words only) stays", names(untouched[3]).join("|"), "Alpha.funscript");
  check("orphan: single video section → no-op",
    ctx._distributeOrphanScripts([sec("Only", ["https://e621.net/posts/8"], []), sec("Script", [], ["Only.funscript"])])[1].scripts.length, 1);
}

// ── _bucketCollectionInputs: drag moves decide the send-time section ──
{
  const b = ctx._bucketCollectionInputs([
    { name: "sv-0", value: "0" }, { name: "ss-3", value: "1" }, { name: "ss-3", value: "2" },
    { name: "cs", value: "0" }, { name: "video", value: "0" },
  ], { "ss-3-1": "0", "cs-0": "2" });
  check("bucket: video stays in its own section", b["0"].videos.map((x) => x.key).join(), "sv-0-0");
  check("bucket: moved script lands in section 0", b["0"].scripts.map((x) => x.key).join(), "ss-3-1");
  check("bucket: unmoved script stays in section 3", b["3"].scripts.map((x) => x.key).join(), "ss-3-2");
  check("bucket: comment script moved into section 2", b["2"].scripts.map((x) => x.key).join(), "cs-0");
  check("bucket: single-mode names are ignored", Object.keys(b).sort().join(), "0,2,3");
  check("bucket: origin parse", JSON.stringify(ctx._collectionItemOrigin("cv")), '{"kind":"video","section":"comments"}');

  // Comment rows render inside per-post groups: the DOM section wins over
  // the parsed origin, and an explicit move wins over both.
  const c = ctx._bucketCollectionInputs([
    { name: "cv", value: "0", section: "c1" }, { name: "cs", value: "0", section: "c1" },
    { name: "cs", value: "1", section: "c1" }, { name: "ss-0", value: "0", section: "x1" },
  ], { "cs-1": "x1" });
  check("bucket: comment rows land in their post group", c["c1"].videos.length + c["c1"].scripts.length, 2);
  check("bucket: user group collects a dragged OP script and a moved comment script",
    c["x1"].scripts.map((x) => x.key).sort().join(), "cs-1,ss-0-0");
}

// ── comment groups & work names from headings ──
check("video-file heading counts as a video heading", ctx._isVideoLinkHeadingText("Alpha_longer.mp4"), true);
check("plain heading is not a video heading", ctx._isVideoLinkHeadingText("Notes"), false);
check("work name drops the video extension", ctx._cleanWorkName("Alpha_longer.mp4"), "Alpha_longer");
check("generic heading yields no work name", ctx._cleanWorkName("Video link"), "");
check("download heading yields no work name", ctx._cleanWorkName("Downloads"), "");
{
  const cv = [{ url: "https://host.example/f/1" }, { url: "https://host.example/f/2" }];
  const cs = [{ url: "https://forum.example/a.funscript" }, { url: "https://forum.example/b.funscript" },
              { url: "https://forum.example/c.funscript" }];
  const groups = ctx._buildCommentGroups([
    { isOP: true, postNumber: 1, subGroups: [{ name: "", videos: [], scripts: [] }] },
    { isOP: false, postNumber: 7, username: "poster", subGroups: [
      { name: "Alpha_longer", videos: [cv[0]], scripts: [cs[0]] },
      { name: "Beta_longer", videos: [cv[1]], scripts: [cs[1]] },
    ] },
    // Same script posted again in a later comment → not listed twice.
    { isOP: false, postNumber: 9, username: "", subGroups: [{ name: "", videos: [], scripts: [cs[1], cs[2]] }] },
  ], cv, cs);
  check("comment groups: one per in-post pairing plus the leftover", groups.length, 3);
  check("comment groups: ids", groups.map((g) => g.id).join(), "c0,c1,c2");
  check("comment groups: named after the work heading", groups[0].name, "Alpha_longer");
  check("comment groups: labelled by post", groups[0].label, "#7 @poster");
  check("comment groups: indices into flat arrays", `${groups[1].videos}|${groups[1].scripts}`, "1|1");
  check("comment groups: duplicate script not repeated", `${groups[2].scripts}`, "2");
  check("comment groups: unnamed post label", groups[2].label, "#9");

  const parsed = {
    title: "Topic Title", sections: [{ name: "Video link" }, { name: "Real Work" }],
    commentGroups: groups, extraSections: [{ id: "x1", name: " " }, { id: "x2", name: "Custom" }],
  };
  check("pair name: generic OP heading → topic title", ctx._collectionPairName(parsed, "0"), "Topic Title");
  check("pair name: real OP heading kept", ctx._collectionPairName(parsed, "1"), "Real Work");
  check("pair name: comment group uses its work name", ctx._collectionPairName(parsed, "c0"), "Alpha_longer");
  check("pair name: unnamed comment group → topic title", ctx._collectionPairName(parsed, "c2"), "Topic Title");
  check("pair name: blank user group → topic title", ctx._collectionPairName(parsed, "x1"), "Topic Title");
  check("pair name: named user group", ctx._collectionPairName(parsed, "x2"), "Custom");
}

// ── formatDuration / basis helpers ──
check("duration m:ss", ctx.formatDuration(201.4), "3:21");
check("duration h:mm:ss", ctx.formatDuration(3725), "1:02:05");
check("duration unknown", ctx.formatDuration(0), "");
check("weakest basis is the guess", ctx._weakestBasis(["name", "order", "duration"]), "order");
check("weakest basis ignores blanks", ctx._weakestBasis(["", "tokens"]), "tokens");
check("basis tag renders the label", ctx._basisTagHTML("order").includes("順序(猜測)"), true);
check("unknown basis renders nothing", ctx._basisTagHTML(""), "");

// ── _workPlanGroups: rows grouped by their labels, plan order first ──
{
  const r = (url, name) => ({ url, name, row: null });
  const rows = {
    videos: [r("v1", "Alpha.mp4"), r("v2", "Alpha mirror.mp4"), r("v3", "Beta.mp4")],
    scripts: [r("s1", "Alpha.funscript"), r("s2", "Beta.funscript"), r("s3", "Loose.funscript")],
  };
  const g = ctx._workPlanGroups(rows, { v1: "Alpha", v2: "Alpha", s1: "Alpha", v3: "Beta", s2: "Beta" }, ["Custom"], ["Alpha", "Beta"]);
  check("work plan: order = plan groups, user group, auto bucket", g.map((x) => x.name).join("|"), "Alpha|Beta|Custom|");
  check("work plan: mirrors share a group", g[0].videos.map((x) => x.url).join(), "v1,v2");
  check("work plan: user group is flagged and empty", g[2].user && g[2].videos.length === 0, true);
  check("work plan: unlabelled script falls into the auto bucket", g[3].scripts.map((x) => x.url).join(), "s3");
  check("work plan: no labels → one auto bucket only", ctx._workPlanGroups(rows, {}, [], []).length, 1);
}

// ── source tag survives the probe swapping the row text for a filename ──
const vidRow = ctx.renderVideoItem(
  { url: "https://e621.net/posts/1234567", label: "e621", source: "OP", priority: 7 }, 0, "v", true);
check("video row carries a source tag", vidRow.includes('<span class="funpairdl-tag-source">e621</span>'), true);
check("source tag sits after the size slot",
  vidRow.indexOf("funpairdl-tag-source") > vidRow.indexOf("funpairdl-size"), true);
const unkRow = ctx.renderVideoItem(
  { url: "https://artist-example.com/work/1", label: "", source: "OP", priority: 11 }, 0, "v", true);
check("unknown host tag falls back to hostname",
  unkRow.includes('<span class="funpairdl-tag-source">artist-example.com</span>'), true);
const scrRow = ctx.renderScriptItem(
  { url: "https://discuss.eroscripts.com/uploads/short-url/x.funscript", filename: "x.funscript", source: "OP" }, 0, "s", true);
check("uploaded script row has no source tag", scrRow.includes("funpairdl-tag-source"), false);
const extRow = ctx.renderScriptItem(
  { url: "https://pixeldrain.com/u/abc", filename: "[External] scripts", source: "OP", isExternal: true }, 0, "s", true);
check("external script row shows its host", extRow.includes('<span class="funpairdl-tag-source">Pixeldrain</span>'), true);

// ── handleSingleSend carries each forum script's real name in `filenames` ──
// A short-url resolves to a CDN path whose basename is a content hash; the
// backend's bundle split runs before download and can only match a script
// to its video by the name the panel saw. External-host placeholders
// ("[External] …") are not filenames and must stay out of the map.
{
  let payload = null;
  ctx.window.funpairdlBridge.sendMessage = (type, data) => {
    if (type === "send-pair") { payload = data; return Promise.resolve({ success: true }); }
    return Promise.resolve({});
  };
  const parsed = {
    title: "Work A + Work B", mode: "single",
    videos: [],
    scripts: [
      { url: "https://cdn.example/0a1b2c3d.funscript", filename: "Work A_regular.funscript", author: "Clothed" },
      { url: "https://pixeldrain.com/u/ext1", filename: "[External] scripts", isExternal: true },
    ],
  };
  const panel = {
    _bundlePlan: {},
    querySelectorAll: (sel) => sel.includes('name="script"') ? [{ value: "0" }, { value: "1" }] : [],
    classList: { add: noop, remove: noop }, parentNode: null,
  };
  const sendBtn = { ...fakeEl, classList: { add: noop, remove: noop } };
  await ctx.handleSingleSend(panel, parsed, sendBtn, "best", true);
  const g = payload && payload.groups && payload.groups[0];
  check("send carries the forum script's real filename",
    g && g.filenames["https://cdn.example/0a1b2c3d.funscript"], "Work A_regular.funscript");
  check("send keeps the author map alongside",
    g && g.script_authors["https://cdn.example/0a1b2c3d.funscript"], "Clothed");
  check("external placeholder is not sent as a filename",
    g && Object.prototype.hasOwnProperty.call(g.filenames, "https://pixeldrain.com/u/ext1"), false);
  check("both script urls are still sent", g && g.script_urls.length, 2);
}

// ── Spoilered catalogues: headings inside <details> that hold real works ──
// An OP that folds each year into a spoiler still lays every work out under
// its own heading; the download line itself is often a heading too
// ("Video: <a> Script: <a>") and must read as content, not a section title.
{
  const link = (href) => ({ href, getAttribute: (n) => (n === "href" ? href : null) });
  const el = (links) => ({ querySelectorAll: () => links });
  check("script-link heading is a download line",
    ctx.isScriptLinkHeading(el([link("https://rule34video.com/video/1/alpha/"), link("/uploads/short-url/abc.funscript")])), true);
  check("plain title heading is not a download line",
    ctx.isScriptLinkHeading(el([link("#p-1-alpha")])), false);
  check("details with a video and a script holds works",
    ctx._detailsHoldsWorks(el([link("https://rule34video.com/video/1/alpha/"), link("/uploads/short-url/abc.funscript")])), true);
  check("details with only a preview image link holds no works",
    ctx._detailsHoldsWorks(el([link("https://cdn.example/preview.gif")])), false);
  check("details with a script but no video holds no works",
    ctx._detailsHoldsWorks(el([link("/uploads/short-url/abc.funscript"), link("https://discuss.eroscripts.com/t/other/2")])), false);
}

// ── Topic-list badges: status → badge ──
{
  const b = (st, v) => { const r = ctx._topicBadge(st, v); return r && `${r.cls}:${r.text}`; };
  check("completed by recorded pair", b({ state: "completed", names: ["Work"] }, false), "completed:✓ 已下載");
  check("completed by title match is outlined", b({ state: "completed", by_title: true }, false), "by-title:✓ 已下載(依標題)");
  check("queued/downloading is active", b({ state: "queued" }, false), "active:⏳ 佇列中");
  check("failed is red", b({ state: "failed" }, true), "failed:✗ 下載失敗");
  check("in FunLib's recycle bin", b({ state: "deleted", names: ["Work"] }, false), "deleted:🗑 已刪除");
  check("opened but never sent", b({ state: "", visited_at: "2026-09-17T04:00:00" }, false), "visited:👁 已開啟");
  check("only the forum's read mark", b({ state: "" }, true), "visited:👁 看過");
  check("nothing known → no badge", b({ state: "" }, false), null);
  check("no status at all → no badge", b(undefined, false), null);
}

// ── batch tiering: only open questions reach the user ──
{
  const none = ctx._batchDecisions({ ambiguous: [], workPlanSplit: false, workBasis: "", bundleBasis: [],
    hasVideos: true, checkedVideos: 1, mergeInto: "", probeFailedAll: false, otherAuthorCommentScripts: 0 });
  check("tier: nothing open -> no decisions", none.length, 0);
  check("tier: auto", ctx._batchTier(none, { nothingSelected: false }), "auto");

  const amb = ctx._batchDecisions({ ambiguous: [{ url: "u", name: "Work v2.mp4", tag: "v2" }],
    hasVideos: true, checkedVideos: 1 });
  check("tier: ambiguous encode/variant asks", amb.length, 1);
  check("tier: ambiguous kind", amb[0].kind, "ambiguous");
  check("tier: ask", ctx._batchTier(amb, { nothingSelected: false }), "ask");

  const viaFolder = ctx._batchDecisions({ hasVideos: true, checkedVideos: 1, libraryViaFolder: "Mock Earlier Work" });
  check("tier: a library work found only through the scripter's folder asks",
        viaFolder.map((d) => d.kind).join(","), "folderlib");

  const guessed = ctx._batchDecisions({ workPlanSplit: true, workBasis: "order", hasVideos: true, checkedVideos: 2 });
  check("tier: guessed pairing asks", guessed.map((d) => d.kind).join(","), "pairing");
  const named = ctx._batchDecisions({ workPlanSplit: true, workBasis: "name", hasVideos: true, checkedVideos: 2 });
  check("tier: named pairing is settled", named.length, 0);

  const bundle = ctx._batchDecisions({ bundleBasis: ["name", "order"], hasVideos: true, checkedVideos: 1 });
  check("tier: weak bundle group asks", bundle.map((d) => d.kind).join(","), "bundle");

  const novid = ctx._batchDecisions({ hasVideos: true, checkedVideos: 0, mergeInto: "", probeFailedAll: true });
  check("tier: no usable video asks", novid[0].kind, "novideo");
  const merged = ctx._batchDecisions({ hasVideos: true, checkedVideos: 0, mergeInto: "F:/lib/Work" });
  check("tier: merged work needs no video", merged.length, 0);

  const comments = ctx._batchDecisions({ hasVideos: true, checkedVideos: 1, otherAuthorCommentScripts: 2 });
  check("tier: collection comment scripts ask", comments[0].kind, "comments");

  const dead = ctx._batchDecisions({ hasVideos: true, checkedVideos: 0, probeFailedAll: true,
    deadReasons: "the-joi-database.com 不支援的網站" });
  check("tier: dead links name the site", dead[0].text.includes("the-joi-database.com"), true);
  const lens = ctx._batchDecisions({ hasVideos: true, checkedVideos: 1,
    scriptLens: [{ dur: 778, n: 4 }, { dur: 1061, n: 4 }] });
  check("tier: scripts of two lengths ask", lens.map((d) => d.kind).join(","), "scriptlen");
  check("tier: script lengths shown", lens[0].text.includes("12:58") && lens[0].text.includes("17:41"), true);

  check("tier: gone post is deleted by default", ctx._batchTier([], { nothingSelected: false, gone: true }), "gone");
  check("tier: gone post kept for its scripts", ctx._batchTier([], { nothingSelected: false, gone: true, goneAction: "keep" }), "auto");
  const keep = ctx._batchDecisions({ hasVideos: true, checkedVideos: 0, probeFailedAll: true, gone: true, goneAction: "keep" });
  check("tier: kept gone post asks nothing about videos", keep.length, 0);
  const scenes = ctx._batchDecisions({ hasVideos: false, checkedVideos: 0, checkedScripts: 3,
    scriptLens: [{ dur: 29, n: 2 }, { dur: 45, n: 1 }] });
  check("tier: scripts of several scenes and no video ask nothing", scenes.length, 0);
  const orphan = ctx._batchDecisions({ hasVideos: true, checkedVideos: 1, checkedScripts: 0 });
  check("tier: a video without any script asks", orphan.map((d) => d.kind).join(), "noscript");
  const merging = ctx._batchDecisions({ hasVideos: true, checkedVideos: 1, checkedScripts: 0, mergeInto: "F:/lib/Work" });
  check("tier: no script into a library work asks nothing more", merging.length, 0);

  check("tier: dead", ctx._batchTier([], { dead: true }), "dead");
  check("tier: library has it all -> done", ctx._batchTier([], { nothingSelected: true, libraryHasWork: true }), "done");
  check("tier: nothing selected without a library hit -> ask", ctx._batchTier([], { nothingSelected: true }), "ask");
}

// ── collection layout: 2+ sections that are works of their own ──
{
  const v = (u) => ({ url: u }); const sc = [{ url: "s" }];
  check("collection: two works with scripts",
    ctx._isCollectionLayout([{ videos: [v("a")], scripts: sc }, { videos: [v("b")], scripts: sc }]), true);
  check("collection: same link repeated under the script heading is one video",
    ctx._isCollectionLayout([{ videos: [v("a")], scripts: [] }, { videos: [v("a")], scripts: sc }]), false);
  check("collection: a notes section listing other episodes is no work",
    ctx._isCollectionLayout([{ videos: [v("e1"), v("e2")], scripts: [] }, { videos: [v("e3")], scripts: [] },
                             { videos: [], scripts: sc }]), false);
}

// ── script lengths: one cluster per cut ──
{
  const c = ctx._durationClusters([777.9, 777.9, 1061.5, 780, 1061.5, 0]);
  check("lengths: two cuts", c.length, 2);
  check("lengths: counts", c.map((x) => x.n).join(","), "3,2");
  check("lengths: filler variants are one cut", ctx._durationClusters([984, 984.4, 990]).length, 1);
}

// ── video plan scopes: a collection plans each section alone ──
{
  const rows = [
    { key: "sv-0-0", section: "0", v: { url: "a" } }, { key: "sv-0-1", section: "0", v: { url: "music" } },
    { key: "sv-1-0", section: "1", v: { url: "b" } }, { key: "cv-0", section: "comments", v: { url: "c" } },
  ];
  const sc = ctx._videoPlanScopes(rows, "collection");
  check("scopes: one per OP section", sc.length, 2);
  check("scopes: comments left out", sc.flat().some((r) => r.section === "comments"), false);
  check("scopes: single post is one plan", ctx._videoPlanScopes(rows, "single").length, 1);
  check("scopes: nothing to plan", ctx._videoPlanScopes([], "single").length, 0);

  // Only the section's first video and its mirrors are settled by the plan.
  const plan = { groups: [
    { members: { a: "chosen", mirror: "mirror" } }, { members: { music: "chosen" } }] };
  const secRows = [
    { key: "sv-0-0", v: { url: "a" } }, { key: "sv-0-1", v: { url: "music" } }, { key: "sv-0-2", v: { url: "mirror" } }];
  const scoped = ctx._planScopeRows(secRows, plan, "collection");
  check("scope rows: first video + its mirror", scoped.map((r) => r.v.url).join(","), "a,mirror");
  check("scope rows: single post takes all", ctx._planScopeRows(secRows, plan, "single").length, 3);
}

// ── pack scripts that repeat an attachment stay home ──
{
  const dup = ctx._duplicatePackScripts(
    [{ axis: "main", size: 15155 }, { axis: "pitch", size: 9011 }],
    [{ axis: "main", size: 15155 }, { axis: "pitch", size: 9000 }, { axis: "main", size: 0 }]);
  check("pack dupes: same axis + size only", dup.join(","), "0");
}

// ── expected download size follows the resolution setting ──
{
  const fmts = [{ height: 360, size: 12 }, { height: 1080, size: 51 }, { height: 2160, size: 148 }];
  check("size: exact height", ctx._expectedSize(fmts, "1080"), 51);
  check("size: no exact height → best", ctx._expectedSize(fmts, "720"), 148);
  check("size: best", ctx._expectedSize(fmts, "best"), 148);
  check("size: unknown", ctx._expectedSize([{ height: 1080, size: 0 }], "1080"), 0);
  const other = ctx._batchDecisions({ hasVideos: true, checkedVideos: 0, probeFailedAll: false,
    deadReasons: "pixeldrain.com 連結已失效", otherLive: 1 });
  check("tier: dead OP link with other sources says so", other[0].text.includes("另有 1 個來源"), true);
}

// ── dead-link wording and creator credits ──
{
  check("dead: unsupported", ctx._deadReason("ERROR: Unsupported URL: https://x"), "下載器還不支援這個網站");
  check("dead: 404", ctx._deadReason("Status 404"), "影片已失效");
  check("dead: other", ctx._deadReason(""), "無法讀取");
  check("kind: pixeldrain 404", ctx._deadKind("Status 404"), "gone");
  check("kind: yt-dlp 404", ctx._deadKind("ERROR: [Rule34Video] 1: Unable to download webpage: HTTP Error 404: Not Found"), "gone");
  check("kind: gofile expired", ctx._deadKind("GoFile content not found — the link has expired or was deleted."), "gone");
  check("kind: tweet without video", ctx._deadKind("ERROR: [twitter] 1: No video could be found in this tweet"), "gone");
  check("kind: paid fanbox", ctx._deadKind("Paid content: pixivFANBOX supporter plan (¥300) required"), "paid");
  check("kind: paid joi", ctx._deadKind("Paid content: this video needs a The JOI Database subscription"), "paid");
  check("kind: creator page", ctx._deadKind("Not a video: pixivFANBOX creator page"), "notvideo");
  check("kind: unsupported", ctx._deadKind("ERROR: Unsupported URL: https://x"), "unsupported");
  check("kind: timeout is not gone", ctx._deadKind("yt-dlp probe timed out after 60s"), "error");
  check("fanbox creator page is a credit link", ctx.isNonVideoPath("https://someone.fanbox.cc/"), true);
  check("fanbox post is not", ctx.isNonVideoPath("https://someone.fanbox.cc/posts/123"), false);
  check("fanbox download is not", ctx.isNonVideoPath("https://downloads.fanbox.cc/files/post/1/a.mp4"), false);
  check("mediafire folder is a pack", ctx.isBundleUrl("https://www.mediafire.com/folder/abc/Name"), true);
  check("mediafire file is not", ctx.isBundleUrl("https://www.mediafire.com/file/abc/x.mp4/file"), false);
  check("credits: title prefix + OP",
    ctx._postCredits({ title: "[Creator] Work - Part", opUsername: "poster" }).join("|"), "Creator|poster");
  check("credits: no prefix", ctx._postCredits({ title: "Work (Suggested)", opUsername: "" }).length, 0);
}

// ── plan candidates: packs, comment works, length mismatch ──
{
  check("video file name", ctx._isVideoFileName("Work Title.mp4"), true);
  check("script is no video file", ctx._isVideoFileName("Work Title.funscript"), false);
  check("readme is no video file", ctx._isVideoFileName("readme.txt"), false);
  // A scripts-only folder holds the post's own scripts; an archive's
  // scripts name the archive's works.
  const packScripts = typeof ctx._packPlanScripts === "function" ? ctx._packPlanScripts([
    { name: "Work Title.funscript", key: "scripts-folder", duration: 0 },
    { name: "Work Title.pitch.funscript", key: "scripts-folder", duration: 0 },
    { name: "Other Work.mp4", key: "archive", duration: 50 },
    { name: "Other Work.funscript", key: "archive", duration: 0 },
    { name: "cover.jpg", key: "archive", duration: 0 },
  ]) : [];
  check("pack scripts: archive videos are not scripts", packScripts.length, 3);
  check("pack scripts: a scripts-only folder's script is the post's",
        packScripts.filter((s) => !s.pack).map((s) => s.name).join("|"),
        "Work Title.funscript|Work Title.pitch.funscript");
  check("pack scripts: an archive's script stays pack",
        packScripts.filter((s) => s.pack).map((s) => s.name).join("|"), "Other Work.funscript");
  const parsed = {
    mode: "single",
    scripts: [{}, {}],
    groupState: { itemGroup: { "video-0": "Main", "video-1": "Alt 1", "video-2": "Alt 2",
                               "script-0": "Main", "script-1": "Alt 1" } },
  };
  check("source: OP stays OP", ctx._planSource(parsed, "video-0", { source: "OP" }), "OP");
  check("source: comment group with its own scripts is a work",
    ctx._planSource(parsed, "video-1", { source: "comment" }), "OP");
  check("source: comment group without scripts is a comment",
    ctx._planSource(parsed, "video-2", { source: "comment" }), "comment");
  check("length: trailer under a longer script", ctx._lengthMismatch(39, 98), true);
  check("length: script ends a bit after", ctx._lengthMismatch(41.9, 46.4), false);
  check("length: script ends before the credits", ctx._lengthMismatch(600, 540), false);
  check("length: script covers a sliver of a long video", ctx._lengthMismatch(1300, 200), true);
  check("length: unknown video", ctx._lengthMismatch(0, 98), false);
  const vl = ctx._batchDecisions({ hasVideos: true, checkedVideos: 1, videoDuration: 39, mainScriptDur: 98 });
  check("decision: video shorter than its script asks", vl.some((d) => d.kind === "videolen"), true);
  check("rule34video model page is a credit link", ctx.isNonVideoPath("https://rule34video.com/models/some-studio/"), true);
  check("pornstars page is a credit link", ctx.isNonVideoPath("https://example.com/pornstars/someone"), true);
}

// ── saved work labels: only the user's ──
{
  const labels = ctx._userLabels({ _bundlePlan: { a: "Work A", b: "Work B", c: "Mine" },
                                   _workPlanSeeded: { a: "Work A", b: "Work B", c: "Work C" } });
  check("saved labels: seeds are not saved", Object.keys(labels).join(","), "c");
  check("saved labels: a dragged row is", labels.c, "Mine");
}

// ── a pack script's work name ──
{
  check("pack work key: axis and tags go", ctx._packWorkKey("Work Night (Hardcore).pitch.funscript"), "worknight");
  check("pack work key: plain", ctx._packWorkKey("WorkNight.funscript"), "worknight");
  check("first word: CamelCase", ctx._firstWord("DracaeneStripSmash.funscript"), "dracaene");
  check("first word: spaced", ctx._firstWord("Jubilee Reverse Cowgirl(Hardcore).funscript"), "jubilee");
  check("first word: digits split", ctx._firstWord("Jubilee4K60FPS.mp4"), "jubilee");
}

// ── send prefs: header controls override the settings ──
{
  const p = ctx._currentPrefs({ video_pick_mode: "best_quality", collect_other_authors: false });
  check("prefs: settings pass through without header controls", p.video_pick_mode, "best_quality");
  check("prefs: resolution floor defaults to best", p.min_resolution, "best");
  check("prefs: other authors from settings", p.collect_other_authors, false);
}

// ── forum gate: Retry-After ──
{
  const now = Date.parse("2026-10-20T00:00:00Z");
  check("retry-after: seconds", ctx._retryAfterMs("12", now), 12000);
  check("retry-after: absent → default", ctx._retryAfterMs(null, now), 30000);
  check("retry-after: capped", ctx._retryAfterMs("99999", now), 180000);
  check("retry-after: http date", ctx._retryAfterMs("Tue, 20 Oct 2026 00:00:45 GMT", now), 45000);
  check("retry-after: junk → 1s floor", ctx._retryAfterMs("soon", now), 1000);
}

// ── whole threads: the post ids still to read ──
{
  const stream = Array.from({ length: 45 }, (_, i) => 100 + i);
  const have = stream.slice(0, 20).map((id) => ({ id }));
  const pages = ctx._remainingPostPages(stream, have);
  check("thread pages: two more pages", pages.length, 2);
  check("thread pages: first unread id", pages[0][0], 120);
  check("thread pages: page size 20", pages[0].length, 20);
  check("thread pages: the rest", pages[1].length, 5);
  check("thread pages: cap honoured", ctx._remainingPostPages(stream, have, 20, 30).flat().length, 10);
  check("thread pages: nothing left", ctx._remainingPostPages(stream.slice(0, 3), have).length, 0);
}

// ── link notes: what the poster wrote next to a link ──
check("note: kept", ctx._cleanLinkNote(" DMM link (to buy): "), "DMM link (to buy)");
check("note: parenthesised after the link", ctx._cleanLinkNote(" (syncs much better imo)"), "syncs much better imo");
check("note: a bare container word says nothing", ctx._cleanLinkNote("Video:"), "");
check("note: a host name says nothing", ctx._cleanLinkNote(" - Mega"), "");
check("note: punctuation only", ctx._cleanLinkNote(" | "), "");
check("note: urls dropped", ctx._cleanLinkNote("older cut https://x.example/abc"), "older cut");
check("note: \"mirror\" alone says nothing", ctx._cleanLinkNote("Mirror:"), "");
check("note: an attachment size says nothing", ctx._cleanLinkNote(" (152.3 KB)"), "");
check("note: size dropped, words kept", ctx._cleanLinkNote(" (1.2 MB) soft version"), "soft version");
check("note: thanks says nothing", ctx._cleanLinkNote("Thanks!"), "");
check("note: long note cut", ctx._cleanLinkNote("a".repeat(300)).length, 120);

// ── other links: paid / store pages kept for the record ──
check("other link: patreon post", ctx._otherLinkHost("https://www.patreon.com/posts/sample-123"), "patreon.com");
check("other link: dlsite subdomain", ctx._otherLinkHost("https://www.dlsite.com/maniax/work/=/product_id/RJ000.html"), "dlsite.com");
check("other link: itch page", ctx._otherLinkHost("https://someone.itch.io/sample-game"), "itch.io");
check("other link: a FANBOX post downloads", ctx._otherLinkHost("https://creator.fanbox.cc/posts/123"), "");
check("other link: a FANBOX front page is kept", ctx._otherLinkHost("https://creator.fanbox.cc/"), "fanbox.cc");
check("other link: pixeldrain is no other link", ctx._otherLinkHost("https://pixeldrain.com/u/abc"), "");

// ── a pasted link becomes a row ──
{
  const v = ctx._pastedRow(" https://pixeldrain.com/u/abc123 ");
  check("paste: file locker is a video row", v.kind, "video");
  check("paste: trimmed", v.item.url, "https://pixeldrain.com/u/abc123");
  check("paste: marked", v.item.pasted, true);
  const s = ctx._pastedRow("https://example.com/files/Sample%20Work.surge.funscript?x=1");
  check("paste: .funscript is a script row", s.kind, "script");
  check("paste: script name decoded", s.item.filename, "Sample Work.surge.funscript");
  check("paste: axis read", s.item.axis, "surge");
  check("paste: airscripts share is a script", ctx._pastedRow("https://airscripts.fun/s/AbC123").kind, "script");
  check("paste: no url", ctx._pastedRow("not a link"), null);
  check("paste: no scheme", ctx._pastedRow("pixeldrain.com/u/abc"), null);
}

// ── forum gate: a request that never answers does not hold the gate ──
{
  const timerCtx = makeCtx("discuss.eroscripts.com");
  Object.assign(timerCtx, { setTimeout, clearTimeout, AbortController });
  timerCtx.fetch = (url, init) => new Promise((resolve, reject) => {
    if (url.includes("stalled")) {
      // only an abort ends it
      if (init && init.signal) init.signal.addEventListener("abort", () => reject(new Error("AbortError")));
      return;
    }
    resolve({ ok: true, status: 200, url });
  });
  vm.createContext(timerCtx);
  vm.runInContext(src, timerCtx, { filename: "content.js" });
  const opts = { minGap: 0, timeout: 50 };
  const stalled = timerCtx.forumFetch("/uploads/short-url/stalled.funscript", opts)
    .then(() => "answered", () => "given up");
  const next = timerCtx.forumFetch("/t/1.json", opts).then((r) => r.status, () => "failed");
  const deadline = new Promise((r) => setTimeout(() => r("still waiting"), 2000));
  check("forum gate: stalled request is given up", await Promise.race([stalled, deadline]), "given up");
  check("forum gate: the next request still runs", await Promise.race([next, deadline]), 200);
}

// One post, three sets of one script under the same names, each in a
// spoiler: the spoiler's label goes into each set's names.
{
  const mk = (url, filename, axis, label) => ({ url, filename, axis, _l: label });
  const sets = [
    mk("a1", "Work.funscript", "main", "soothing"), mk("a2", "Work.pitch.funscript", "pitch", "soothing"),
    mk("b1", "Work.funscript", "main", "medium"), mk("b2", "Work.pitch.funscript", "pitch", "medium"),
    mk("c1", "Work.funscript", "main", "exciting"), mk("c2", "Work.surge.funscript", "surge", "exciting"),
  ];
  ctx._labelRepeatedScripts(sets, (s) => s._l);
  check("repeated sets: L0 named by its spoiler", sets[0].filename, "Work (soothing).funscript");
  check("repeated sets: axis stays last", sets[3].filename, "Work (medium).pitch.funscript");
  check("repeated sets: a name only one set has is labelled too", sets[5].filename, "Work (exciting).surge.funscript");
  check("repeated sets: the label goes along apart for the backend", sets[2].setLabel, "medium");
  const nip = [mk("n1", "Work.Lnip.funscript", "lnip", "soothing"), mk("n2", "Work.Lnip.funscript", "lnip", "medium")];
  ctx._labelRepeatedScripts(nip, (s) => s._l);
  check("repeated sets: nipple channel keeps its suffix last", nip[0].filename, "Work (soothing).Lnip.funscript");
  check("detectAxis knows the nipple channels", ctx.detectAxis("Work.Rnip.funscript"), "rnip");
  const lone = [mk("x", "Work.funscript", "main", "Script"), mk("y", "Work.pitch.funscript", "pitch", "Script")];
  ctx._labelRepeatedScripts(lone, (s) => s._l);
  check("one set in a spoiler keeps its names", lone[0].filename, "Work.funscript");
  check("one set in a spoiler sends no label", lone[0].setLabel, undefined);
}

if (failures) {
  console.error(`\n${failures} assertion(s) failed`);
  process.exit(1);
}
console.log("\nAll content.js helper assertions passed");
