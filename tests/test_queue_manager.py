"""Tests for QueueManager.add_pair with script_authors."""
import asyncio
import threading
from pathlib import Path

from funpairdl.core.pair import (
    FileType, ItemState, Pair, PairItem, PairState, SegmentInfo,
)
from funpairdl.core.queue_manager import QueueManager


def _vi(name, ftype):
    return PairItem(url="u/" + name, filename=name, file_type=ftype)


def _completed_pair(name):
    item = _vi(f"{name}.mp4", FileType.VIDEO)
    item.state = ItemState.COMPLETED
    item.segments = [SegmentInfo(index=0, range_start=0, range_end=9,
                                 downloaded=10, temp_file="x.part0")]
    pair = Pair(name=name, items=[item])
    pair.state = PairState.COMPLETED
    return pair


class TestPlanBundleSplit:
    """plan_bundle_split is the preview the panel shows AND the split the
    queue performs; a user plan (url → label) overrides the name heuristic."""

    def test_clips_named_by_post_number_get_their_own_scripts(self):
        # A collection of short booru clips, a script each named by the
        # clip's post number; the hosts title the clips by tag lists that
        # share nothing with the scripts, and the lengths all but tie. By
        # position nearly every folder got another clip's video.
        ids = [1000101, 1000202, 1000303, 1000404]
        vids = []
        for i, n in enumerate(ids):
            v = PairItem(url=f"https://rule34.xyz/post/{n}", filename=f"mock tags, heroine {i} - Rule 34 XYZ (1)",
                         file_type=FileType.VIDEO)
            vids.append(v)
        # Scripts out of the videos' order, one with three takes "(Label) <id>",
        # one whose video is not in the bundle (its link died).
        scripts = [_vi(n, FileType.FUNSCRIPT) for n in (
            "1000303.funscript", "1000101.funscript", "(Alpha) 1000404.funscript",
            "(Beta) 1000404.funscript", "1000202.funscript", "1000999.funscript")]
        durations = {v.url: 8.0 for v in vids} | {s.url: 8.0 for s in scripts}
        groups = QueueManager().plan_bundle_split(vids + scripts, None, "Mock Clips Collection",
                                                  durations=durations)
        by_video = {g["videos"][0].url: sorted(s.filename for s in g["scripts"]) for g in groups if g["videos"]}
        assert by_video == {
            "https://rule34.xyz/post/1000101": ["1000101.funscript"],
            "https://rule34.xyz/post/1000202": ["1000202.funscript"],
            "https://rule34.xyz/post/1000303": ["1000303.funscript"],
            "https://rule34.xyz/post/1000404": ["(Alpha) 1000404.funscript", "(Beta) 1000404.funscript"],
        }
        takes = next(g for g in groups if g["videos"] and g["videos"][0].url.endswith("1000404"))
        assert takes["name"] == "1000404"  # the labels are variants, not the work's name
        lone = [g for g in groups if not g["videos"]]
        assert [(g["name"], [s.filename for s in g["scripts"]]) for g in lone] == [("1000999", ["1000999.funscript"])]

    def test_a_replys_unmatched_script_is_its_own_work_in_a_split(self):
        # Two scenes and their scripts, plus a reply's combined script that
        # fits neither: it is not the first scene's variant.
        items = [_vi("Show Scene 1.mp4", FileType.VIDEO), _vi("Show Scene 1.funscript", FileType.FUNSCRIPT),
                 _vi("Show Scene 2.mp4", FileType.VIDEO), _vi("Show Scene 2.funscript", FileType.FUNSCRIPT)]
        combined = _vi("Show Scenes 1 2 3.funscript", FileType.FUNSCRIPT)
        combined.group = "Alt 1"
        durations = {items[0].url: 160, items[1].url: 160, items[2].url: 140, items[3].url: 140,
                     combined.url: 574.7}
        groups = QueueManager().plan_bundle_split(
            items + [combined], None, "Pack", {"Alt 1": {"display_name": "Show Scenes 1 2 3"}},
            durations=durations)
        own = [g for g in groups if combined in g["scripts"]]
        assert len(own) == 1 and own[0]["videos"] == [] and own[0]["scripts"] == [combined]
        assert own[0]["name"] == "Show Scenes 1 2 3"
        assert len(groups) == 3

    def test_scripts_of_several_scenes_without_a_video_are_works_each(self):
        # VR scripts of renders sold on Patreon: no video link at all.
        names = ["Show_Scene01_VR.funscript", "Show_Scene01_VR.pitch.funscript",
                 "Show_Scene02_VR.funscript", "Show_Scene03_VR.funscript"]
        items = [_vi(n, FileType.FUNSCRIPT) for n in names]
        durations = {items[0].url: 45.15, items[1].url: 45.15, items[2].url: 29.317, items[3].url: 29.317}
        groups = QueueManager().plan_bundle_split(items, None, "Show VR", durations=durations)
        assert [g["name"] for g in groups] == ["Show_Scene01_VR", "Show_Scene02_VR", "Show_Scene03_VR"]
        assert [len(g["scripts"]) for g in groups] == [2, 1, 1]
        assert all(g["videos"] == [] for g in groups)

    def test_a_script_set_placed_by_position_stays_together(self):
        # Three renders of one dance; one multi-axis script set whose names
        # share nothing with the videos. Placing file by file handed the L0,
        # the roll+twist and the sway to three different works.
        vids = [_vi(f"Mock Render {c}.mp4", FileType.VIDEO) for c in "ABC"]
        base = "Iwara_-_SampleSet_Q9_Source"
        scripts = [_vi(f"{base}{sfx}.funscript", FileType.FUNSCRIPT)
                   for sfx in ("", ".roll", ".twist", ".sway (1)")]
        groups = QueueManager().plan_bundle_split(vids + scripts, None, "Mock Dance Pack")
        holders = [g for g in groups if g["scripts"]]
        assert len(holders) == 1
        assert sorted(s.filename for s in holders[0]["scripts"]) == sorted(s.filename for s in scripts)

    def test_scripts_of_two_lengths_without_a_video_are_two_works(self):
        a, b = _vi("Maker_Doggy_VR.funscript", FileType.FUNSCRIPT), _vi("Maker_Ride_VR.funscript", FileType.FUNSCRIPT)
        groups = QueueManager().plan_bundle_split([a, b], None, "Maker VR", durations={a.url: 60.08, b.url: 66.55})
        assert len(groups) == 2

    def test_flavours_of_one_script_without_a_video_stay_one_work(self):
        a, b = _vi("Show.funscript", FileType.FUNSCRIPT), _vi("Show (soft).funscript", FileType.FUNSCRIPT)
        assert QueueManager().plan_bundle_split([a, b], None, "Show", durations={a.url: 90, b.url: 90.2}) is None

    def test_a_variant_the_video_plan_named_stays_with_its_work(self):
        # Folder files of no known length: "<Work> edit.mp4", answered "another
        # version", has no script of its own name — it is the work's variant.
        v, e = _vi("Maker Wife.mp4", FileType.VIDEO), _vi("Maker Wife edit.mp4", FileType.VIDEO)
        s = _vi("Maker Wife.funscript", FileType.FUNSCRIPT)
        qm = QueueManager()
        groups = qm.plan_bundle_split([v, e, s], None, "Maker Wife")
        assert groups is not None and len(groups) == 2          # the name heuristic alone splits
        groups = qm.plan_bundle_split([v, e, s], None, "Maker Wife",
                                      works={v.url: "maker wife", e.url: "maker wife"})
        assert len(groups) == 1 and groups[0]["videos"] == [v, e] and groups[0]["scripts"] == [s]

    def test_a_replys_script_stays_a_variant_of_a_single_work(self):
        v, s = _vi("Show.mp4", FileType.VIDEO), _vi("Show.funscript", FileType.FUNSCRIPT)
        alt = _vi("Show (other take).funscript", FileType.FUNSCRIPT)
        alt.group = "Alt 1"
        assert QueueManager().plan_bundle_split([v, s, alt], None, "Show") is None

    def test_exact_length_beats_a_name_match_of_another_length(self):
        # "Pixie Purr (2 loops)": the long loop's video is named after the
        # post, the short loop's is not; both scripts carry the post's name.
        long_v = _vi("Pixie Purr.mp4", FileType.VIDEO)
        short_v = _vi("clip by somebody.webm", FileType.VIDEO)
        s_short = _vi("Maker Pixie Purr Normal Loop.funscript", FileType.FUNSCRIPT)
        s_long = _vi("Maker Pixie Purr Accelerating Loop.funscript", FileType.FUNSCRIPT)
        durations = {long_v.url: 107.65, short_v.url: 47.404, s_short.url: 47.404, s_long.url: 107.668}
        groups = QueueManager().plan_bundle_split([long_v, short_v, s_short, s_long], None, "Pack",
                                                  durations=durations)
        by_video = {g["videos"][0].url: [sc.url for sc in g["scripts"]] for g in groups}
        assert by_video[short_v.url] == [s_short.url]
        assert by_video[long_v.url] == [s_long.url]

    def test_scripters_names_beat_slugs_and_page_titles(self):
        # A host's slug ("heroine-a-full") or page title ("… | Rule 34 Video
        # #<id>") names the folder worse than the script beside it.
        items = [
            _vi("heroine-a-full.mp4", FileType.VIDEO),
            _vi("Artist Heroine A Reverse Cowgirl.funscript", FileType.FUNSCRIPT),
            _vi("heroine-a-loop.mp4", FileType.VIDEO),
            _vi("Artist Heroine A Reverse Cowgirl Loop.funscript", FileType.FUNSCRIPT),
            _vi("Heroine B (Series… Rule 34 Video #10000000001 _ Rule34 Dev.mp4", FileType.VIDEO),
            _vi("Artist Heroine B Reverse Cowgirl.funscript", FileType.FUNSCRIPT),
            _vi("pixie_bath-scene.mp4", FileType.VIDEO),
            _vi("pixie_bath-scene.funscript", FileType.FUNSCRIPT),
        ]
        groups = QueueManager().plan_bundle_split(items, None, "Pack")
        by_video = {g["videos"][0].filename: g["name"] for g in groups}
        assert by_video["heroine-a-full.mp4"] == "Artist Heroine A Reverse Cowgirl"
        assert by_video["heroine-a-loop.mp4"] == "Artist Heroine A Reverse Cowgirl Loop"
        assert by_video["Heroine B (Series… Rule 34 Video #10000000001 _ Rule34 Dev.mp4"] ==             "Artist Heroine B Reverse Cowgirl"
        # a slug beside a slug: nothing better, the video's stays
        assert by_video["pixie_bath-scene.mp4"] == "pixie_bath-scene"

    def _items(self):
        items = []
        for n in ["Alpha", "Beta", "Gamma"]:
            items.append(_vi(n + ".mp4", FileType.VIDEO))
            items.append(_vi(n + ".funscript", FileType.FUNSCRIPT))
        return items

    def test_preview_without_plan_matches_heuristic_split(self):
        qm = QueueManager()
        groups = qm.plan_bundle_split(self._items(), None, "Pack")
        assert groups is not None and len(groups) == 3
        assert all(len(g["videos"]) == 1 and len(g["scripts"]) == 1 for g in groups)
        assert all(g["label"] == "" for g in groups)
        split = qm._auto_split_bundle_pair(Pair(name="Pack", items=self._items()))
        assert [p.name for p in split] == [g["name"] for g in groups]

    def test_plan_moves_files_into_labelled_groups(self):
        items = self._items()
        # The user says Gamma's script really belongs with Beta's video, and
        # names that group; Alpha is left to the heuristic.
        plan = {"u/Beta.mp4": "Beta Special", "u/Gamma.funscript": "Beta Special",
                "u/Gamma.mp4": "Gamma solo"}
        groups = QueueManager().plan_bundle_split(items, plan, "Pack")
        by_label = {g["label"]: g for g in groups}
        assert set(by_label) == {"", "Beta Special", "Gamma solo"}
        assert [i.filename for i in by_label["Beta Special"]["videos"]] == ["Beta.mp4"]
        # Beta's own script was not placed: it follows the video it is
        # named after into the user's group.
        assert [i.filename for i in by_label["Beta Special"]["scripts"]] == ["Gamma.funscript", "Beta.funscript"]
        assert by_label["Beta Special"]["name"] == "Beta Special"
        assert [i.filename for i in by_label["Gamma solo"]["videos"]] == ["Gamma.mp4"]
        # Alpha: heuristic pair.
        alpha = by_label[""]
        assert [i.filename for i in alpha["videos"]] == ["Alpha.mp4"]
        assert sorted(i.filename for i in alpha["scripts"]) == ["Alpha.funscript"]

    def test_mirror_on_a_file_host_is_not_split_from_the_source_page(self):
        # The same work: the iwara page (descriptive slug) and a pixeldrain
        # re-upload whose filename carries a site prefix and bracket tags.
        iwara = PairItem(url="https://www.iwara.tv/video/abc123def/work-title-part-4",
                         filename="Work Title Part 4", file_type=FileType.VIDEO)
        pd = PairItem(url="https://pixeldrain.com/u/MkId0103",
                      filename="Iwara - Work Title Part 4 [abc123def] [Source].mp4",
                      file_type=FileType.VIDEO)
        scripts = [_vi("Iwara - Work Title Part 4 abc123def Source.funscript", FileType.FUNSCRIPT),
                   _vi("Iwara - Work Title Part 4 abc123def Source.pitch.funscript", FileType.FUNSCRIPT)]
        assert QueueManager()._mirror_key(pd.filename) == QueueManager()._mirror_key("work-title-part-4")
        assert QueueManager().plan_bundle_split([iwara, pd, *scripts], None, "T") is None
        # A genuinely different part is still split.
        other = PairItem(url="https://www.iwara.tv/video/zzz/work-title-part-5",
                         filename="Work Title Part 5", file_type=FileType.VIDEO)
        assert QueueManager().plan_bundle_split([iwara, pd, other], None, "T") is not None

    def test_hints_pair_scene_named_scripts_with_tagged_posts(self):
        # Four booru posts whose titles are alike (two even identical), and
        # scripts named after the scene. Only the posts' tags can tell.
        def vid(n, url):
            return PairItem(url=url, filename=n, file_type=FileType.VIDEO)
        videos = [
            vid("alpha and beta (game) created by author", "https://e621.net/posts/1"),
            vid("alpha and beta (game) created by author", "https://e621.net/posts/2"),
            vid("gamma fox (game) created by author", "https://e621.net/posts/3"),
            vid("gamma fox (game) created by author", "https://e621.net/posts/4"),
        ]
        scripts = [
            _vi("author - fox dom blowjob.funscript", FileType.FUNSCRIPT),
            _vi("author - fox kneeling blowjob.funscript", FileType.FUNSCRIPT),
            _vi("author - fox reverse cowgirl.funscript", FileType.FUNSCRIPT),
            _vi("author - fox shower.funscript", FileType.FUNSCRIPT),
        ]
        hints = {
            "https://e621.net/posts/1": "fellatio dominant_female sofa_sex sex",
            "https://e621.net/posts/2": "fellatio kneeling_oral_position standing sex",
            "https://e621.net/posts/3": "reverse_cowgirl_position dominant_female sex",
            "https://e621.net/posts/4": "shower shower_sex from_behind_position sex",
        }
        groups = QueueManager().plan_bundle_split(videos + scripts, None, "T", hints=hints)
        assert groups is not None and len(groups) == 4
        # Same-titled posts on the same host are distinct works, and their
        # folders must not collide: the second of each pair carries its id.
        names = [g["name"] for g in groups]
        assert len(set(names)) == 4
        assert any(n.endswith("[2]") for n in names) and any(n.endswith("[4]") for n in names)
        by_video = {g["videos"][0].url: [s.filename for s in g["scripts"]] for g in groups}
        assert by_video["https://e621.net/posts/4"] == ["author - fox shower.funscript"]
        assert by_video["https://e621.net/posts/3"] == ["author - fox reverse cowgirl.funscript"]
        assert by_video["https://e621.net/posts/2"] == ["author - fox kneeling blowjob.funscript"]
        assert by_video["https://e621.net/posts/1"] == ["author - fox dom blowjob.funscript"]

    def test_duration_decides_when_names_and_tags_tie(self):
        # Two HMVs with tag-soup names that share every word; the scripts'
        # lengths pick them apart. A third video in range of nothing stays
        # unpaired → order rescue, flagged as a guess.
        v1 = PairItem(url="https://host.example/v/1", filename="hmv tags mix a.mp4", file_type=FileType.VIDEO)
        v2 = PairItem(url="https://host.example/v/2", filename="hmv tags mix b.mp4", file_type=FileType.VIDEO)
        v3 = PairItem(url="https://host.example/v/3", filename="hmv tags mix c.mp4", file_type=FileType.VIDEO)
        s1 = _vi("edit one.funscript", FileType.FUNSCRIPT)
        s2 = _vi("edit two.funscript", FileType.FUNSCRIPT)
        s3 = _vi("edit three.funscript", FileType.FUNSCRIPT)
        durations = {v1.url: 201.0, v2.url: 154.0, v3.url: 300.0,
                     s1.url: 199.5, s2.url: 153.2, s3.url: 240.0}
        groups = QueueManager().plan_bundle_split([v1, v2, v3, s1, s2, s3], None, "T", durations=durations)
        by_video = {g["videos"][0].url: g for g in groups}
        assert [s.filename for s in by_video[v1.url]["scripts"]] == ["edit one.funscript"]
        assert by_video[v1.url]["basis"] == "duration"
        assert [s.filename for s in by_video[v2.url]["scripts"]] == ["edit two.funscript"]
        assert [s.filename for s in by_video[v3.url]["scripts"]] == ["edit three.funscript"]
        assert by_video[v3.url]["basis"] == "order"
        assert by_video[v3.url]["script_basis"][s3.url] == "order"

    def test_duration_declines_when_two_videos_are_in_range(self):
        v1 = PairItem(url="https://host.example/v/1", filename="loop a.mp4", file_type=FileType.VIDEO)
        v2 = PairItem(url="https://host.example/v/2", filename="loop b.mp4", file_type=FileType.VIDEO)
        s = _vi("thing.funscript", FileType.FUNSCRIPT)
        durations = {v1.url: 30.0, v2.url: 31.0, s.url: 30.5}
        groups = QueueManager().plan_bundle_split([v1, v2, s], None, "T", durations=durations)
        # Undecidable by duration → placed by document order and marked so.
        g = next(g for g in groups if g["scripts"])
        assert g["basis"] == "order"

    def test_script_metadata_link_names_its_video(self):
        v1 = PairItem(url="https://host.example/v/1", filename="x.mp4", file_type=FileType.VIDEO)
        v2 = PairItem(url="https://host.example/v/2", filename="y.mp4", file_type=FileType.VIDEO)
        s = _vi("unrelated name.funscript", FileType.FUNSCRIPT)
        groups = QueueManager().plan_bundle_split(
            [v1, v2, s], None, "T", links={s.url: "https://host.example/v/2/"})
        g = next(g for g in groups if g["scripts"])
        assert g["videos"][0] is v2 and g["basis"] == "link"

    def test_name_match_reports_name_basis(self):
        groups = QueueManager().plan_bundle_split(self._items(), None, "Pack")
        assert all(g["basis"] == "name" for g in groups)

    def test_single_video_is_never_split_by_stale_labels(self):
        # The preview saw two encodes and labelled every row; the user then
        # unchecked one video. One video + its script must stay one work.
        v = PairItem(url="https://pixeldrain.com/u/abc", filename="Show-P4-RF35.mkv", file_type=FileType.VIDEO)
        s = _vi("Show.funscript", FileType.FUNSCRIPT)
        plan = {v.url: "Show-P4-RF35", s.url: "Show"}
        assert QueueManager().plan_bundle_split([v, s], plan, "Show") is None

    def test_two_encodes_of_one_work_are_mirrors(self):
        # Same title, one carrying encode tags, same length → one work, not two.
        a = PairItem(url="https://pixeldrain.com/u/aaa", filename="[Author] Show.mkv", file_type=FileType.VIDEO)
        b = PairItem(url="https://pixeldrain.com/u/bbb", filename="[Author] Show-P4-RF35.mkv", file_type=FileType.VIDEO)
        s = _vi("[Author] Show.funscript", FileType.FUNSCRIPT)
        qm = QueueManager()
        assert qm.plan_bundle_split([a, b, s], None, "T", durations={a.url: 183.7, b.url: 183.6}) is None
        # Different lengths → genuinely different videos → split.
        assert qm.plan_bundle_split([a, b, s], None, "T", durations={a.url: 183.7, b.url: 240.0}) is not None
        # Codec / rate-factor tokens alone never distinguish works.
        assert qm._match_key("Show x265 RF35 10bit") == qm._match_key("Show")

    def test_plan_with_two_labels_splits_even_a_mirror_set(self):
        # Same-named videos are normally kept as one pair (mirrors); an
        # explicit two-label plan says they are distinct works.
        items = [_vi("Clip.mp4", FileType.VIDEO), _vi("Clip.mp4", FileType.VIDEO)]
        items[1].url = "u/other/Clip.mp4"
        assert QueueManager().plan_bundle_split(items, None, "P") is None
        plan = {"u/Clip.mp4": "One", "u/other/Clip.mp4": "Two"}
        groups = QueueManager().plan_bundle_split(items, plan, "P")
        assert [g["label"] for g in groups] == ["One", "Two"]

    def test_pair_bundle_plan_round_trips_and_drives_the_split(self):
        pair = Pair(name="Pack", items=self._items())
        pair.bundle_plan = {"u/Alpha.mp4": "Custom", "u/Alpha.funscript": "Custom"}
        assert Pair.from_dict(pair.to_dict()).bundle_plan == pair.bundle_plan
        split = QueueManager()._auto_split_bundle_pair(pair)
        assert "Custom" in [p.name for p in split]
        custom = next(p for p in split if p.name == "Custom")
        assert sorted(i.filename for i in custom.items) == ["Alpha.funscript", "Alpha.mp4"]


class TestAutoSplitBundlePair:
    def test_splits_distinct_works(self):
        # A folder of distinct scenes (each video + its script) must split
        # into one pair per work — NOT collapse into one pair with the
        # extra scripts promoted to .alt variants.
        names = ["[Gweda] Mockie", "[Teamboobs]Mockie", "[simao] Mockie"]
        items = []
        for n in names:
            items.append(_vi(n + ".mp4", FileType.VIDEO))
            items.append(_vi(n + ".funscript", FileType.FUNSCRIPT))
        result = QueueManager()._auto_split_bundle_pair(Pair(name="Pack", items=items))
        assert result is not None
        assert len(result) == 3
        for p in result:
            assert sum(1 for i in p.items if i.file_type == FileType.VIDEO) == 1
            assert sum(1 for i in p.items if i.file_type == FileType.FUNSCRIPT) == 1

    def test_split_names_use_display_name_and_op_title(self):
        # OP (Main) + two comment Alts, each a distinct work. The videos carry
        # iwara URL slugs as filenames (what _identity picks for matching), but
        # the split children must be NAMED from the post title (OP) and each
        # Alt's display_name — not from the slug.
        from funpairdl.utils.filename import sanitize_filename

        def norm(s):
            return sanitize_filename(QueueManager._clean_title(s))

        def gi(name, ftype, group):
            it = _vi(name, ftype)
            it.group = group
            return it

        items = [
            gi("demo-game-mock-battle-2.mp4", FileType.VIDEO, "Main"),
            gi("demo-game-mock-battle-2.funscript", FileType.FUNSCRIPT, "Main"),
            gi("sample-author-demo-knight-segs.mp4", FileType.VIDEO, "Alt 1"),
            gi("sample-author-demo-knight-segs.funscript", FileType.FUNSCRIPT, "Alt 1"),
            gi("x9zk.mp4", FileType.VIDEO, "Alt 3"),
            gi("x9zk.funscript", FileType.FUNSCRIPT, "Alt 3"),
        ]
        pair = Pair(name="[Author] Post Title 2", items=items)
        pair.alt_group_config = {
            "Alt 1": {"display_name": "Sample Author - Demo Knight Segs"},
            "Alt 3": {"display_name": "Distinct Alt Three"},
        }
        result = QueueManager()._auto_split_bundle_pair(pair)
        assert result is not None and len(result) == 3
        names = {p.name for p in result}
        assert norm("[Author] Post Title 2") in names        # OP -> post title
        assert norm("Sample Author - Demo Knight Segs") in names  # Alt 1 display
        assert norm("Distinct Alt Three") in names            # Alt 3 display
        # URL slugs must NOT have been used to name any work
        assert norm("demo-game-mock-battle-2") not in names
        assert norm("x9zk") not in names
        assert norm("sample-author-demo-knight-segs") not in names

    def test_plain_bundle_without_alts_still_uses_stems(self):
        # No alt_group_config and many Main videos: nothing better than the
        # per-video stem is available, so behavior is unchanged.
        names = ["[Gweda] Mockie", "[Teamboobs]Mockie", "[simao] Mockie"]
        items = []
        for n in names:
            items.append(_vi(n + ".mp4", FileType.VIDEO))
            items.append(_vi(n + ".funscript", FileType.FUNSCRIPT))
        result = QueueManager()._auto_split_bundle_pair(Pair(name="Pack", items=items))
        assert result is not None and len(result) == 3
        # "Pack" (the bundle title) must NOT have leaked onto any child, since
        # there are multiple Main videos (no single OP).
        assert all(p.name != "Pack" for p in result)

    def test_mirror_videos_not_split(self):
        # Same work mirrored on two hosts (identical name) is one pair.
        items = [
            _vi("Mockie.mp4", FileType.VIDEO),
            _vi("Mockie.mp4", FileType.VIDEO),
            _vi("Mockie.funscript", FileType.FUNSCRIPT),
        ]
        assert QueueManager()._auto_split_bundle_pair(Pair(name="Mockie", items=items)) is None

    def test_single_video_not_split(self):
        items = [
            _vi("A.mp4", FileType.VIDEO),
            _vi("A.funscript", FileType.FUNSCRIPT),
            _vi("A.pitch.funscript", FileType.FUNSCRIPT),
        ]
        assert QueueManager()._auto_split_bundle_pair(Pair(name="A", items=items)) is None

    def test_real_names_pair_one_to_one(self):
        # Regression for the RobinMock bundle bug: a list of N works, each a
        # video + its same-named script. With real filenames every script must
        # attach to ITS OWN video. The bug (items carried only URL-code names,
        # so no stem matched) dumped all scripts onto the first pair as
        # .alt/.alt1/... variants and named pairs after random file ids.
        works = [
            "Robin Mock - Wild demo clip one",
            "Robin Mock - Second demo clip title",
            "Robin Mock - Third demo clip keeps going",
        ]
        items = []
        for w in works:
            items.append(_vi(w + ".mp4", FileType.VIDEO))
            items.append(_vi(w + ".funscript", FileType.FUNSCRIPT))
        result = QueueManager()._auto_split_bundle_pair(Pair(name="Collection", items=items))
        assert result is not None
        assert len(result) == 3
        for p in result:
            vids = [i for i in p.items if i.file_type == FileType.VIDEO]
            scrs = [i for i in p.items if i.file_type == FileType.FUNSCRIPT]
            assert len(vids) == 1
            assert len(scrs) == 1                       # no alt pile-up
            # script paired with the matching work, pair named by the real stem
            assert Path(vids[0].filename).stem == Path(scrs[0].filename).stem
            assert p.name == Path(vids[0].filename).stem


    def test_matches_across_prefix_and_resolution(self):
        # Real bundles give scripts a "(CHARACTER)" prefix and/or a different
        # resolution tag than the video. Matching must still pair them with the
        # right work — the MockTea bug orphaned the video and dumped the script
        # onto the first pair as a .alt because it required an exact prefix.
        items = [
            # Decoy with the LONGEST name — unmatched scripts get dumped on the
            # first (longest) pair, so if matching were broken the lunara script
            # would land here instead of on its real video. It must not.
            _vi("a-very-long-unrelated-decoy-scene-title-here_2160p.mp4", FileType.VIDEO),
            _vi("a-very-long-unrelated-decoy-scene-title-here_2160p.funscript", FileType.FUNSCRIPT),
            _vi("gifts-of-lunara-qzx2_2160p.mp4", FileType.VIDEO),
            _vi("MockElf_4Some.mp4", FileType.VIDEO),
            _vi("(MOCKHEART)gifts-of-lunara-qzx2_1080p.funscript", FileType.FUNSCRIPT),
            _vi("(Left)MockElf_4Some.funscript", FileType.FUNSCRIPT),
        ]
        result = QueueManager()._auto_split_bundle_pair(Pair(name="Vault", items=items))
        assert result is not None and len(result) == 3
        by = {p.name: p for p in result}
        # the lunara script matched its video, not the longest decoy pair
        decoy = by["a-very-long-unrelated-decoy-scene-title-here_2160p"]
        assert all("lunara" not in i.filename.lower() for i in decoy.items)
        bless = by["gifts-of-lunara-qzx2_2160p"]
        drae = by["MockElf_4Some"]
        assert any(i.file_type == FileType.FUNSCRIPT and "lunara" in i.filename.lower()
                   for i in bless.items)
        assert any(i.file_type == FileType.FUNSCRIPT and "mockelf" in i.filename.lower()
                   for i in drae.items)
        for p in result:  # exactly 1V + 1S each, no orphan, no pileup
            assert sum(1 for i in p.items if i.file_type == FileType.VIDEO) == 1
            assert sum(1 for i in p.items if i.file_type == FileType.FUNSCRIPT) == 1


class TestBundleFilenames:
    """A pre-expanded bundle sends file-locker URLs whose path is a random id;
    the extension supplies the real names via `filenames` so the backend names
    items correctly instead of guessing the id."""

    def test_grouped_uses_provided_filenames(self):
        qm = QueueManager()
        pair = qm.add_pair(
            name="Collection",
            groups=[{
                "name": "Main",
                "video_urls": ["https://pixeldrain.com/u/MkId0101"],
                "script_urls": ["https://pixeldrain.com/u/MkId0102"],
                "filenames": {
                    "https://pixeldrain.com/u/MkId0101": "Robin Mock - Wild.mp4",
                    "https://pixeldrain.com/u/MkId0102": "Robin Mock - Wild.funscript",
                },
            }],
        )
        vids = [i for i in pair.items if i.file_type == FileType.VIDEO]
        scrs = [i for i in pair.items if i.file_type == FileType.FUNSCRIPT]
        assert vids[0].filename == "Robin Mock - Wild.mp4"
        assert scrs[0].filename == "Robin Mock - Wild.funscript"

    def test_falls_back_to_url_guess_without_filenames(self):
        qm = QueueManager()
        pair = qm.add_pair(
            name="X",
            groups=[{"name": "Main", "video_urls": ["https://pixeldrain.com/u/MkId0101"]}],
        )
        vids = [i for i in pair.items if i.file_type == FileType.VIDEO]
        assert vids[0].filename == "MkId0101"  # _guess_filename → URL tail

    def test_legacy_flat_list_uses_filenames(self):
        qm = QueueManager()
        pair = qm.add_pair(
            name="X",
            video_urls=["https://pixeldrain.com/u/abc"],
            filenames={"https://pixeldrain.com/u/abc": "Real Name.mp4"},
        )
        vids = [i for i in pair.items if i.file_type == FileType.VIDEO]
        assert vids[0].filename == "Real Name.mp4"

    def test_provided_filename_cannot_escape_folder(self):
        # A web-supplied name is used directly as the on-disk path, so a
        # traversal attempt must be sanitized away (no separators / no `..`
        # that resolves outside the download dir).
        qm = QueueManager()
        evil = r"..\..\..\Users\Public\Startup\evil.lnk"
        pair = qm.add_pair(
            name="X",
            groups=[{
                "name": "Main",
                "video_urls": ["https://pixeldrain.com/u/abc"],
                "filenames": {"https://pixeldrain.com/u/abc": evil},
            }],
        )
        fn = pair.items[0].filename
        assert "/" not in fn and "\\" not in fn
        # the sanitized name must stay inside the output dir
        resolved = (Path(pair.output_dir) / fn).resolve()
        assert Path(pair.output_dir).resolve() in resolved.parents


class TestAlreadyOnDisk:
    """Phase 0 skip: a funscript counts as on disk only at the exact size —
    a same-named file of another size is a different script (a Filler
    variant an earlier run filed under the plain name). Video sizes are
    estimates, so a video counts once the file is at least that big."""

    def test_funscript_needs_exact_size(self, tmp_path):
        f = tmp_path / "Work.funscript"
        f.write_bytes(b"x" * 120)
        item = _vi("Work.funscript", FileType.FUNSCRIPT)
        item.total_bytes = 100
        assert QueueManager._already_on_disk(item, f) is False
        item.total_bytes = 120
        assert QueueManager._already_on_disk(item, f) is True

    def test_video_accepts_at_least_expected_size(self, tmp_path):
        f = tmp_path / "Work.mp4"
        f.write_bytes(b"x" * 120)
        item = _vi("Work.mp4", FileType.VIDEO)
        item.total_bytes = 100
        assert QueueManager._already_on_disk(item, f) is True
        item.total_bytes = 200
        assert QueueManager._already_on_disk(item, f) is False

    def test_unknown_size_or_missing_file_is_not_on_disk(self, tmp_path):
        item = _vi("Work.funscript", FileType.FUNSCRIPT)
        assert QueueManager._already_on_disk(item, tmp_path / "Work.funscript") is False
        item.total_bytes = 10
        assert QueueManager._already_on_disk(item, tmp_path / "missing.funscript") is False


class TestForeignFiles:
    """A pair downloading into an existing work must not take the name of a
    file that was already there: the download replaced the library's script
    (and a same-named larger file passed for the new one already done)."""

    def test_download_never_takes_a_foreign_name(self):
        new = _vi("Work [Artist].funscript", FileType.FUNSCRIPT)
        pair = Pair(name="Work [Artist]", items=[new], foreign_files=["Work [Artist].funscript", "Work [Artist].mp4"])
        QueueManager._dedupe_item_filenames(pair)
        assert new.filename == "Work [Artist] (2).funscript"

    def test_foreign_files_round_trip(self):
        pair = Pair(name="W", foreign_files=["W.funscript"])
        assert Pair.from_dict(pair.to_dict()).foreign_files == ["W.funscript"]
        assert Pair.from_dict({"name": "old"}).foreign_files == []

    def test_add_pair_records_the_folder(self, tmp_path):
        qm = QueueManager(download_dir=tmp_path)
        work = tmp_path / "Work"
        work.mkdir()
        (work / "Work.funscript").write_text("{}", encoding="utf-8")
        pair = qm.add_pair(name="Work", video_urls=[], script_urls=["https://h/x.funscript"])
        assert pair.foreign_files == ["Work.funscript"]


class TestDedupeItemFilenames:
    """Two attachments of one post resolve to the same original upload name
    (the forum CDN serves the author's filename); in one folder the second
    would overwrite the first, so later duplicates get a " (n)" suffix."""

    def test_second_same_name_gets_suffix(self):
        a = _vi("Work.funscript", FileType.FUNSCRIPT)
        b = _vi("Work.funscript", FileType.FUNSCRIPT)
        b.url = "u/other"
        v = _vi("Work.mp4", FileType.VIDEO)
        pair = Pair(name="Work", items=[v, a, b])
        QueueManager._dedupe_item_filenames(pair)
        assert a.filename == "Work.funscript"
        assert b.filename == "Work (2).funscript"
        assert v.filename == "Work.mp4"

    def test_three_way_and_case_insensitive(self):
        items = [_vi("Work.funscript", FileType.FUNSCRIPT),
                 _vi("work.FUNSCRIPT", FileType.FUNSCRIPT),
                 _vi("Work.funscript", FileType.FUNSCRIPT)]
        QueueManager._dedupe_item_filenames(Pair(name="Work", items=items))
        assert [i.filename for i in items] == ["Work.funscript", "work (2).FUNSCRIPT", "Work (3).funscript"]

    def test_completed_item_keeps_its_name(self):
        done = _vi("Work.funscript", FileType.FUNSCRIPT)
        done.state = ItemState.COMPLETED
        new = _vi("Work.funscript", FileType.FUNSCRIPT)
        QueueManager._dedupe_item_filenames(Pair(name="Work", items=[new, done]))
        assert new.filename == "Work.funscript"
        assert done.filename == "Work.funscript"   # already on disk; never renamed here
        # …but the pending one that collides with a completed one is suffixed
        # when the completed one is seen first
        done2 = _vi("Other.funscript", FileType.FUNSCRIPT)
        done2.state = ItemState.COMPLETED
        new2 = _vi("Other.funscript", FileType.FUNSCRIPT)
        QueueManager._dedupe_item_filenames(Pair(name="Other", items=[done2, new2]))
        assert new2.filename == "Other (2).funscript"


class TestRequeueFailedPair:
    def test_requeue_failed_applies_new_resolution(self):
        # Re-adding a failed work must adopt the new submission's
        # preferred_resolution — e.g. switching to "best" after a bilibili
        # "format not available" failure — not silently keep the old value.
        qm = QueueManager()
        p1 = qm.add_pair(
            name="VKWork",
            video_urls=["https://m.vk.com/video-1_2"],
            preferred_resolution="1080",
        )
        p1.state = PairState.FAILED
        for i in p1.items:
            i.state = ItemState.FAILED
            i.error_message = "boom"

        p2 = qm.add_pair(
            name="VKWork",
            video_urls=["https://m.vk.com/video-1_2"],
            preferred_resolution="best",
        )
        assert p2 is p1                            # reused, not duplicated
        assert p1.preferred_resolution == "best"   # new pref applied
        assert p1.state == PairState.QUEUED
        assert all(i.state == ItemState.PENDING for i in p1.items)


    def test_requeue_failed_adopts_new_sources(self):
        # The source 404'd; the user picks a mirror in the panel and re-sends.
        # The re-queued pair must download the mirror, keep the script that
        # already finished, and drop the dead URL.
        qm = QueueManager()
        p1 = qm.add_pair(
            name="Work",
            video_urls=["https://dead.example/v/1"],
            script_urls=["https://cdn.example/s.funscript"],
        )
        p1.state = PairState.FAILED
        vid, scr = p1.items
        vid.state = ItemState.FAILED
        vid.error_message = "404"
        scr.state = ItemState.COMPLETED

        p2 = qm.add_pair(
            name="Work",
            video_urls=["https://mirror.example/u/abc"],
            script_urls=["https://cdn.example/s.funscript"],
        )
        assert p2 is p1
        assert p1.state == PairState.QUEUED
        urls = [i.url for i in p1.items]
        assert "https://mirror.example/u/abc" in urls
        assert "https://dead.example/v/1" not in urls
        assert scr in p1.items and scr.state == ItemState.COMPLETED   # kept, not re-downloaded
        new_vid = next(i for i in p1.items if i.url == "https://mirror.example/u/abc")
        assert new_vid.state == ItemState.PENDING


class TestAddPairAuthors:
    def test_add_pair_with_script_authors(self):
        qm = QueueManager()
        pair = qm.add_pair(
            name="Test",
            video_urls=["http://x.com/v.mp4"],
            script_urls=["http://x.com/a.funscript", "http://x.com/b.funscript"],
            script_authors={
                "http://x.com/a.funscript": "Alice",
                "http://x.com/b.funscript": "Bob",
            },
        )
        scripts = pair.script_items
        assert len(scripts) == 2
        assert scripts[0].author == "Alice"
        assert scripts[1].author == "Bob"

    def test_add_pair_without_script_authors(self):
        qm = QueueManager()
        pair = qm.add_pair(
            name="Test",
            video_urls=["http://x.com/v.mp4"],
            script_urls=["http://x.com/s.funscript"],
        )
        scripts = pair.script_items
        assert len(scripts) == 1
        assert scripts[0].author == ""

    def test_add_pair_partial_authors(self):
        """Some scripts have authors, some don't."""
        qm = QueueManager()
        pair = qm.add_pair(
            name="Test",
            video_urls=[],
            script_urls=["http://x.com/a.funscript", "http://x.com/b.funscript"],
            script_authors={"http://x.com/a.funscript": "OnlyA"},
        )
        scripts = pair.script_items
        assert scripts[0].author == "OnlyA"
        assert scripts[1].author == ""

    def test_author_ordering_preserved(self):
        """Authors should appear in the order they're added."""
        qm = QueueManager()
        pair = qm.add_pair(
            name="Order Test",
            video_urls=["http://x.com/v.mp4"],
            script_urls=[
                "http://x.com/first.funscript",
                "http://x.com/second.funscript",
                "http://x.com/third.funscript",
            ],
            script_authors={
                "http://x.com/first.funscript": "Alpha",
                "http://x.com/second.funscript": "Beta",
                "http://x.com/third.funscript": "Gamma",
            },
        )
        authors = [s.author for s in pair.script_items]
        assert authors == ["Alpha", "Beta", "Gamma"]


class TestResumePair:
    """Resuming must re-queue the pair so the pump restarts it. Pausing
    cancels the live download coroutine, so resume can't rely on waking a
    paused coroutine — it has to reset items to PENDING + mark QUEUED."""

    def _qm_with_pair(self, pair_state, item_states):
        qm = QueueManager()
        items = [_vi(f"f{i}.mp4", FileType.VIDEO) for i in range(len(item_states))]
        for it, st in zip(items, item_states):
            it.state = st
        pair = Pair(name="P", items=items)
        pair.state = pair_state
        qm.pairs.append(pair)
        return qm, pair

    def test_paused_pair_requeues(self):
        qm, pair = self._qm_with_pair(
            PairState.PAUSED, [ItemState.PAUSED, ItemState.PAUSED]
        )
        qm.resume_pair(pair.id)
        assert pair.state == PairState.QUEUED
        assert all(i.state == ItemState.PENDING for i in pair.items)

    def test_stuck_downloading_with_paused_items_recovers(self):
        # An earlier buggy resume could leave the pair DOWNLOADING while its
        # items stayed PAUSED with no task running. Resume must rescue it.
        qm, pair = self._qm_with_pair(
            PairState.DOWNLOADING, [ItemState.PAUSED, ItemState.COMPLETED]
        )
        qm.resume_pair(pair.id)
        assert pair.state == PairState.QUEUED
        assert pair.items[0].state == ItemState.PENDING
        assert pair.items[1].state == ItemState.COMPLETED  # untouched

    def test_failed_pair_requeues(self):
        qm, pair = self._qm_with_pair(
            PairState.FAILED, [ItemState.FAILED, ItemState.COMPLETED]
        )
        qm.resume_pair(pair.id)
        assert pair.state == PairState.QUEUED
        assert pair.items[0].state == ItemState.PENDING
        assert pair.items[1].state == ItemState.COMPLETED

    def test_completed_pair_is_noop(self):
        qm, pair = self._qm_with_pair(
            PairState.COMPLETED, [ItemState.COMPLETED]
        )
        qm.resume_pair(pair.id)
        assert pair.state == PairState.COMPLETED


class TestRetention:
    """archive_completed / clear_completed — the retention policy that keeps
    the live queue (and every save/rebuild) small."""

    def _counted_qm(self):
        qm = QueueManager()
        calls = {"queue_changed": 0, "save": 0}
        qm.on_queue_changed = lambda: calls.__setitem__(
            "queue_changed", calls["queue_changed"] + 1)
        qm.on_save_needed = lambda: calls.__setitem__("save", calls["save"] + 1)
        return qm, calls

    def test_archive_completed_keeps_newest(self):
        qm, calls = self._counted_qm()
        completed = [_completed_pair(f"C{i}") for i in range(5)]
        queued = Pair(name="Q", items=[_vi("q.mp4", FileType.VIDEO)])
        qm.pairs = completed[:3] + [queued] + completed[3:]
        archived_batches = []
        qm.archive_sink = archived_batches.append

        n = qm.archive_completed(keep=2)

        assert n == 3
        # Newest completed (list tail) survive; queued pair untouched.
        assert qm.pairs == [queued, completed[3], completed[4]]
        # Archived dicts are the 3 OLDEST completed, segments stripped.
        assert len(archived_batches) == 1
        batch = archived_batches[0]
        assert [d["name"] for d in batch] == ["C0", "C1", "C2"]
        for d in batch:
            assert all(it["segments"] == [] for it in d["items"])
        # One queue-changed + one save for the whole batch.
        assert calls == {"queue_changed": 1, "save": 1}

    def test_archive_completed_noop_under_keep(self):
        qm, calls = self._counted_qm()
        qm.pairs = [_completed_pair("A"), _completed_pair("B")]
        qm.archive_sink = lambda batch: (_ for _ in ()).throw(
            AssertionError("sink must not be called"))
        assert qm.archive_completed(keep=2) == 0
        assert len(qm.pairs) == 2
        assert calls == {"queue_changed": 0, "save": 0}

    def test_archive_sink_failure_keeps_pairs_live(self):
        qm, calls = self._counted_qm()
        qm.pairs = [_completed_pair(f"C{i}") for i in range(3)]

        def _boom(batch):
            raise OSError("disk full")

        qm.archive_sink = _boom
        assert qm.archive_completed(keep=0) == 0
        assert len(qm.pairs) == 3          # nothing dropped on sink failure
        assert calls == {"queue_changed": 0, "save": 0}

    def test_clear_completed_removes_all_in_one_batch(self):
        qm, calls = self._counted_qm()
        queued = Pair(name="Q", items=[_vi("q.mp4", FileType.VIDEO)])
        qm.pairs = [_completed_pair("A"), queued, _completed_pair("B")]
        archived_batches = []
        qm.archive_sink = archived_batches.append

        assert qm.clear_completed() == 2
        assert qm.pairs == [queued]
        assert len(archived_batches) == 1
        assert [d["name"] for d in archived_batches[0]] == ["A", "B"]
        # ONE queue-changed + ONE save — not one per removed pair.
        assert calls == {"queue_changed": 1, "save": 1}

    def test_clear_completed_empty_is_silent(self):
        qm, calls = self._counted_qm()
        qm.pairs = [Pair(name="Q", items=[_vi("q.mp4", FileType.VIDEO)])]
        assert qm.clear_completed() == 0
        assert calls == {"queue_changed": 0, "save": 0}

    def test_clear_completed_proceeds_on_sink_failure(self):
        # User explicitly asked to clear — a broken archive must not block it.
        qm, _ = self._counted_qm()
        qm.pairs = [_completed_pair("A")]

        def _boom(batch):
            raise OSError("disk full")

        qm.archive_sink = _boom
        assert qm.clear_completed() == 1
        assert qm.pairs == []


class TestSnapshotDicts:
    def test_snapshot_returns_pair_dicts(self):
        qm = QueueManager()
        qm.pairs = [_completed_pair("A")]
        snap = qm.snapshot_dicts()
        assert len(snap) == 1
        assert snap[0]["name"] == "A"
        assert snap[0]["state"] == "completed"

    def test_snapshot_thread_safety_smoke(self):
        # A mutator thread churns the queue (append + clear_completed) while
        # this thread snapshots continuously. Every snapshot must be a fully
        # serialized list — no exception, no torn pair.
        qm = QueueManager()
        stop = threading.Event()
        errors = []

        def _mutate():
            i = 0
            try:
                while not stop.is_set():
                    with qm._pairs_lock:
                        qm.pairs.append(_completed_pair(f"C{i}"))
                    if i % 5 == 0:
                        qm.clear_completed()
                    i += 1
            except Exception as e:  # pragma: no cover
                errors.append(e)

        t = threading.Thread(target=_mutate, daemon=True)
        t.start()
        try:
            for _ in range(300):
                snap = qm.snapshot_dicts()
                for d in snap:
                    assert "items" in d and "state" in d
        finally:
            stop.set()
            t.join(timeout=5)
        assert not errors


class TestGetQueueStatus:
    def test_status_strips_segments(self):
        qm = QueueManager()
        qm.pairs = [_completed_pair("A")]
        assert qm.pairs[0].items[0].segments  # in-memory records intact
        status = qm.get_queue_status()
        assert status[0]["items"][0]["segments"] == []
        # stripping must not mutate the live objects
        assert qm.pairs[0].items[0].segments


class TestAddPairSizes:
    """Probed sizes from the extension flow into total_bytes at add time so
    Size/ETA are visible before the pair ever wins a download slot."""

    def test_grouped_sizes_applied(self):
        qm = QueueManager()
        v = "https://pixeldrain.com/u/MkId0101"
        s = "https://pixeldrain.com/u/MkId0102"
        pair = qm.add_pair(
            name="Sized",
            groups=[{
                "name": "Main",
                "video_urls": [v],
                "script_urls": [s],
                "sizes": {v: 123456789, s: 4321},
            }],
        )
        vids = [i for i in pair.items if i.file_type == FileType.VIDEO]
        scrs = [i for i in pair.items if i.file_type == FileType.FUNSCRIPT]
        assert vids[0].total_bytes == 123456789
        assert scrs[0].total_bytes == 4321

    def test_flat_sizes_applied(self):
        qm = QueueManager()
        url = "https://pixeldrain.com/u/abc"
        pair = qm.add_pair(name="X", video_urls=[url], sizes={url: 777})
        assert pair.items[0].total_bytes == 777

    def test_missing_or_zero_sizes_default_to_zero(self):
        qm = QueueManager()
        url = "https://pixeldrain.com/u/abc"
        pair = qm.add_pair(name="X", video_urls=[url], sizes={url: None})
        assert pair.items[0].total_bytes == 0
        pair2 = qm.add_pair(name="Y", video_urls=["https://pixeldrain.com/u/z"])
        assert pair2.items[0].total_bytes == 0


class TestOrganizeAsync:
    def _organized_call_tracker(self, qm):
        calls = []
        qm._organize_output = lambda pair: calls.append(("organize", pair.id))
        qm._undo_organize = lambda pair: calls.append(("undo", pair.id))
        return calls

    def test_organize_pair_async_runs_and_flags(self):
        qm = QueueManager()
        pair = _completed_pair("A")
        qm.pairs = [pair]
        calls = self._organized_call_tracker(qm)
        assert asyncio.run(qm.organize_pair_async(pair.id)) is True
        assert calls == [("organize", pair.id)]

    def test_organize_rejects_wrong_state(self):
        qm = QueueManager()
        pair = Pair(name="Q", items=[_vi("q.mp4", FileType.VIDEO)])
        qm.pairs = [pair]  # still QUEUED
        assert asyncio.run(qm.organize_pair_async(pair.id)) is False
        pair2 = _completed_pair("B")
        pair2.organized = True
        qm.pairs = [pair2]
        assert asyncio.run(qm.organize_pair_async(pair2.id)) is False

    def test_undo_requires_organized(self):
        qm = QueueManager()
        pair = _completed_pair("A")
        qm.pairs = [pair]
        assert asyncio.run(qm.undo_organize_pair_async(pair.id)) is False
        pair.organized = True
        calls = self._organized_call_tracker(qm)
        assert asyncio.run(qm.undo_organize_pair_async(pair.id)) is True
        assert calls == [("undo", pair.id)]

    def test_reorganize_chains_undo_then_organize(self):
        qm = QueueManager()
        pair = _completed_pair("A")
        pair.organized = True
        qm.pairs = [pair]
        calls = self._organized_call_tracker(qm)
        assert asyncio.run(qm.reorganize_pair_async(pair.id)) is True
        assert calls == [("undo", pair.id), ("organize", pair.id)]

    def test_busy_guard_rejects_concurrent_organize(self):
        qm = QueueManager()
        pair = _completed_pair("A")
        qm.pairs = [pair]
        assert qm._begin_organize(pair.id)  # someone else is organizing
        try:
            assert asyncio.run(qm.organize_pair_async(pair.id)) is False
            assert asyncio.run(qm.reorganize_pair_async(pair.id)) is False
        finally:
            qm._end_organize(pair.id)
        # guard released → works again
        self._organized_call_tracker(qm)
        assert asyncio.run(qm.organize_pair_async(pair.id)) is True


class TestCleanTitle:
    def test_bundle_url_detection(self):
        assert QueueManager._is_bundle_url("https://pixeldrain.com/l/abc123")
        # /d/ is a filesystem folder (may hold per-pack subfolders) — a bundle.
        assert QueueManager._is_bundle_url("https://pixeldrain.com/d/MkId0104")
        assert QueueManager._is_bundle_url("https://mega.nz/folder/abc#key")
        assert not QueueManager._is_bundle_url("https://pixeldrain.com/u/abc123")
        assert not QueueManager._is_bundle_url("https://mega.nz/file/abc#key")
        # A single file *within* a folder is not a bundle — it must not be
        # re-expanded once resolved, or it would loop on the folder URL.
        assert not QueueManager._is_bundle_url(
            "https://mega.nz/folder/abc#key/file/FILEHANDLE"
        )


class TestOrganizeDedupOnRedownload:
    """A video-only pair makes reconcile bail (no script), so it falls to
    _organize_output. When the organized target name already holds a
    pre-existing copy, the rename is skipped — historically that left the
    fresh download as a duplicate. It must now be dropped iff byte-identical."""

    def _video_pair(self, out_dir, name, download_name):
        item = PairItem(url="u/" + download_name, filename=download_name,
                        file_type=FileType.VIDEO)
        item.state = ItemState.COMPLETED
        return Pair(name=name, items=[item], output_dir=str(out_dir))

    def _base(self, name):
        from funpairdl.utils.filename import sanitize_filename
        return sanitize_filename(QueueManager._clean_title(name))

    def test_drops_byte_identical_redownload(self, tmp_path):
        name = "MockTest"
        base = self._base(name)
        existing = tmp_path / f"{base}.mp4"
        existing.write_bytes(b"VIDEO-BYTES" * 1000)
        dl = tmp_path / "mock-bunny_1080p.mp4"
        dl.write_bytes(existing.read_bytes())  # identical re-download
        pair = self._video_pair(tmp_path, name, "mock-bunny_1080p.mp4")

        QueueManager()._organize_output(pair)

        assert existing.exists()
        assert not dl.exists()                      # duplicate removed
        assert pair.items[0].filename == f"{base}.mp4"   # manifest -> survivor
        mp4s = list(tmp_path.glob("*.mp4"))
        assert len(mp4s) == 1

    def test_keeps_both_when_content_differs(self, tmp_path):
        name = "MockTest"
        base = self._base(name)
        existing = tmp_path / f"{base}.mp4"
        existing.write_bytes(b"ORIGINAL-RENDER" * 1000)
        dl = tmp_path / "mock-bunny_1080p.mp4"
        dl.write_bytes(b"DIFFERENT-CHARACTER-VARIANT" * 1000)  # different bytes
        pair = self._video_pair(tmp_path, name, "mock-bunny_1080p.mp4")

        QueueManager()._organize_output(pair)

        assert existing.exists()
        assert dl.exists()                          # variant kept, not deleted
        assert len(list(tmp_path.glob("*.mp4"))) == 2


class TestVariantVideosStayOneWork:
    """Two renders of one work on the same host with a single script set
    (a picker batch of "Work (nude).mp4", "Work (stockings).mp4" and
    "Work[.axis].funscript") are one pair — the split once made two folders
    and dealt the axis set out between them."""

    @staticmethod
    def _v(fid, name):
        return PairItem(url=f"https://pixeldrain.com/u/{fid}", filename=name, file_type=FileType.VIDEO)

    @staticmethod
    def _s(fid, name):
        return PairItem(url=f"https://pixeldrain.com/u/{fid}", filename=name, file_type=FileType.FUNSCRIPT)

    def test_two_renders_with_one_script_set_do_not_split(self):
        items = [
            self._v("aaaa1111", "[Auth] Work Title (nude).mp4"),
            self._v("bbbb2222", "[Auth] Work Title (stockings).mp4"),
            self._s("cccc3333", "[Auth] Work Title.funscript"),
            self._s("dddd4444", "[Auth] Work Title.pitch.funscript"),
            self._s("eeee5555", "[Auth] Work Title.surge.funscript"),
        ]
        qm = QueueManager()
        assert qm.plan_bundle_split(items, None, "[Auth] Work Title") is None
        assert qm._auto_split_bundle_pair(Pair(name="[Auth] Work Title", items=items)) is None

    def test_a_dot_in_the_authors_name_keeps_the_nude_variant_with_its_work(self):
        # "[Mr. No Face] …": cutting at that dot keyed every video "mr", so
        # the two cuts no longer differed by a tag and the bare one was split
        # off without a script.
        items = [
            PairItem(url="https://pixeldrain.com/u/aaaa1111", filename="[Mr. No Face] Work Title! (Nude).mp4",
                     file_type=FileType.VIDEO),
            PairItem(url="https://pixeldrain.com/u/bbbb2222", filename="[Mr. No Face] Work Title!.mp4",
                     file_type=FileType.VIDEO),
            PairItem(url="https://pixeldrain.com/u/cccc3333", filename="[Mr. No Face] Work Title.funscript",
                     file_type=FileType.FUNSCRIPT),
            PairItem(url="https://pixeldrain.com/u/dddd4444", filename="[Mr. No Face] Work Title.pitch.funscript",
                     file_type=FileType.FUNSCRIPT),
        ]
        assert QueueManager().plan_bundle_split(items, None, "[Mr. No Face] Work Title") is None

    def test_two_works_of_an_author_with_a_dot_are_not_mirrors(self):
        assert QueueManager._mirror_key("[Mr. No Face] Alpha") != QueueManager._mirror_key("[Mr. No Face] Beta")
        assert QueueManager._mirror_key("[Auth] Work.mp4") == QueueManager._mirror_key("[Auth] Work")

    def test_parts_with_their_own_scripts_still_split(self):
        items = [
            self._v("aaaa1111", "Scene (part 1).mp4"),
            self._v("bbbb2222", "Scene (part 2).mp4"),
            self._s("cccc3333", "Scene (part 1).funscript"),
            self._s("dddd4444", "Scene (part 2).funscript"),
        ]
        groups = QueueManager().plan_bundle_split(items, None, "Scene")
        assert groups is not None and len(groups) == 2
        for g in groups:
            assert len(g["videos"]) == 1 and len(g["scripts"]) == 1
            assert g["scripts"][0].filename.startswith(g["videos"][0].filename.rsplit(".", 1)[0])

    def test_same_titled_posts_without_a_tag_stay_apart(self):
        # Identical names on one host are two posts titled alike, not variants.
        items = [
            self._v("aaaa1111", "Same Title.mp4"),
            self._v("bbbb2222", "Same Title.mp4"),
            self._s("cccc3333", "Same Title.funscript"),
        ]
        assert QueueManager().plan_bundle_split(items, None, "Same Title") is not None


class TestAbbreviatedScriptNames:
    def test_acronym_and_number_meet_the_video(self):
        v4 = PairItem(url="https://hmvmania.com/video/auth-bedroom-diary-series-04/",
                      filename="[Auth] Bedroom Diary Series 04.mp4", file_type=FileType.VIDEO)
        v1 = PairItem(url="https://hmvmania.com/video/auth-bedroom-diary-series-01/",
                      filename="[Auth] Bedroom Diary Series 01.mp4", file_type=FileType.VIDEO)
        s4 = _vi("BDS04.funscript", FileType.FUNSCRIPT)
        s1 = _vi("BDS#01.funscript", FileType.FUNSCRIPT)
        groups = QueueManager().plan_bundle_split([v4, v1, s4, s1], None, "Pack")
        by_video = {g["videos"][0].url: g for g in groups}
        assert [s.filename for s in by_video[v4.url]["scripts"]] == ["BDS04.funscript"]
        assert [s.filename for s in by_video[v1.url]["scripts"]] == ["BDS#01.funscript"]
        assert by_video[v4.url]["basis"] == "tokens"


class TestCharacterAltSplit:
    def test_same_length_scriptless_videos_join_the_scripted_work(self):
        a = PairItem(url="https://pd/u/a", filename="[StudioX] Lumi (Ember alt) scene 3.mp4", file_type=FileType.VIDEO)
        b = PairItem(url="https://pd/u/b", filename="studiox-pip-ember-alt-scene-3.mp4", file_type=FileType.VIDEO)
        c = PairItem(url="https://pd/u/c", filename="moss-ember-alt-scene-3.mp4", file_type=FileType.VIDEO)
        s = _vi("StudioX Lumi (Ember alt) scene 3.funscript", FileType.FUNSCRIPT)
        durations = {a.url: 41.98, b.url: 41.98, c.url: 41.99, s.url: 46.4}
        groups = QueueManager().plan_bundle_split([c, b, a, s], None, "T", durations=durations)
        assert groups is not None and len(groups) == 1
        assert {v.url for v in groups[0]["videos"]} == {a.url, b.url, c.url}
        assert groups[0]["videos"][0] is a
        assert [x.url for x in groups[0]["scripts"]] == [s.url]

    def test_another_length_stays_its_own_work(self):
        a = PairItem(url="https://pd/u/a", filename="[StudioX] Lumi scene 3.mp4", file_type=FileType.VIDEO)
        b = PairItem(url="https://pd/u/b", filename="[StudioX] Pip scene 4.mp4", file_type=FileType.VIDEO)
        s = _vi("StudioX Lumi scene 3.funscript", FileType.FUNSCRIPT)
        groups = QueueManager().plan_bundle_split(
            [a, b, s], None, "T", durations={a.url: 41.98, b.url: 63.0, s.url: 41.0})
        assert groups is not None and len(groups) == 2


class TestLengthsAndPlacedVideos:
    def test_a_script_far_longer_than_a_token_match_goes_by_length(self):
        trailer = PairItem(url="https://tube/v/1", filename="Garden Party Episode 3 Trailer [Studio].mp4",
                           file_type=FileType.VIDEO)
        full = PairItem(url="https://booru/v/2", filename="Booru - tag one, tag two - 123.mp4",
                        file_type=FileType.VIDEO)
        s = _vi("Studio Garden Party - Part 3.funscript", FileType.FUNSCRIPT)
        groups = QueueManager().plan_bundle_split(
            [trailer, full, s], None, "T",
            durations={trailer.url: 45.7, full.url: 727.6, s.url: 727.64})
        g = next(g for g in groups if g["scripts"])
        assert g["videos"][0] is full and g["basis"] == "length"

    def test_unplaced_script_joins_the_placed_video_it_is_named_after(self):
        main = PairItem(url="https://tube/v/1", filename="Garden Party Part 3.mp4", file_type=FileType.VIDEO)
        comp = PairItem(url="https://pd/u/c", filename="[Studio] Garden Party (1-3).mp4", file_type=FileType.VIDEO)
        s1 = _vi("Garden Party Part 3.funscript", FileType.FUNSCRIPT)
        s2 = _vi("Studio Garden Party (1-3).funscript", FileType.FUNSCRIPT)
        plan = {main.url: "Garden Party Part 3", s1.url: "Garden Party Part 3",
                comp.url: "[Studio] Garden Party (1-3)"}
        groups = QueueManager().plan_bundle_split([main, comp, s1, s2], plan, "T")
        by_label = {g["label"]: g for g in groups}
        assert [x.url for x in by_label["[Studio] Garden Party (1-3)"]["scripts"]] == [s2.url]
        assert [x.url for x in by_label["Garden Party Part 3"]["scripts"]] == [s1.url]

    def test_compressed_and_uncompressed_are_one_work(self):
        assert QueueManager._mirror_key("[Studio] Work (1-3) uncompressed.mp4") ==             QueueManager._mirror_key("[Studio] Work (1-3).mp4")

    def test_length_outranks_shared_words_of_a_compilation(self):
        # "Work - Part 3" shares its words with the compilation "Work
        # (1-3)"; its length only with the booru copy of Part 3.
        booru = PairItem(url="https://booru/v/2", filename="Booru - tag one, tag two - 123.mp4",
                         file_type=FileType.VIDEO)
        comp = PairItem(url="https://pd/u/c", filename="[Studio] Garden Party (1-3).mp4", file_type=FileType.VIDEO)
        p3 = _vi("Studio Garden Party - Part 3.funscript", FileType.FUNSCRIPT)
        c1 = _vi("Studio Garden Party (1-3).funscript", FileType.FUNSCRIPT)
        groups = QueueManager().plan_bundle_split(
            [booru, comp, p3, c1], None, "T", durations={booru.url: 727.6, p3.url: 727.64, c1.url: 1297.9})
        by_video = {g["videos"][0].url: g for g in groups}
        assert [x.url for x in by_video[booru.url]["scripts"]] == [p3.url]
        assert [x.url for x in by_video[comp.url]["scripts"]] == [c1.url]

    def test_a_work_is_named_by_its_script_when_the_host_title_says_nothing(self):
        booru = PairItem(url="https://booru/v/2", filename="Booru - tag one, tag two - 123.mp4",
                         file_type=FileType.VIDEO)
        other = PairItem(url="https://tube/v/1", filename="Garden Party Trailer.mp4", file_type=FileType.VIDEO)
        p3 = _vi("Studio Garden Party - Part 3.funscript", FileType.FUNSCRIPT)
        groups = QueueManager().plan_bundle_split(
            [other, booru, p3], None, "T", durations={booru.url: 727.6, other.url: 45.0, p3.url: 727.64})
        g = next(g for g in groups if g["scripts"])
        assert g["name"] == "Studio Garden Party - Part 3"

    def test_one_work_with_variants_is_not_split_into_itself(self):
        a = PairItem(url="https://pd/u/a", filename="[StudioX] Lumi (Ember alt) scene 3.mp4", file_type=FileType.VIDEO)
        b = PairItem(url="https://pd/u/b", filename="studiox-pip-ember-alt-scene-3.mp4", file_type=FileType.VIDEO)
        s = _vi("StudioX Lumi (Ember alt) scene 3.funscript", FileType.FUNSCRIPT)
        for it, d in ((a, 41.98), (b, 41.98), (s, 46.4)):
            it.duration = d
        pair = Pair(name="[StudioX] Lumi + 1 Alt", items=[b, a, s])
        assert QueueManager()._auto_split_bundle_pair(pair) is None
        assert pair.items[0] is a
        # The panel's label for the one work changes nothing either.
        pair.bundle_plan = {a.url: "Lumi", b.url: "Lumi", s.url: "Lumi"}
        assert QueueManager()._auto_split_bundle_pair(pair) is None


def _mp4(seconds: float) -> bytes:
    import struct

    def atom(t, b):
        return struct.pack(">I", 8 + len(b)) + t + b
    mvhd = atom(b"mvhd", bytes(4) + struct.pack(">II", 0, 0) + struct.pack(">II", 1000, int(seconds * 1000)) + bytes(80))
    return atom(b"ftyp", b"isom" + bytes(12)) + atom(b"moov", mvhd + atom(b"trak", bytes(16))) + atom(b"mdat", bytes(64))


class TestAnotherCutIsAnotherFolder:
    def test_a_title_folder_holding_another_cut_is_not_merged_into(self, tmp_path):
        qm = QueueManager()
        work = tmp_path / "Studio Date"
        work.mkdir()
        (work / "Studio Date.mp4").write_bytes(_mp4(155.3))
        assert qm._work_dir_for(work, [180.35]) == tmp_path / "Studio Date (2)"
        # The same cut (or an unknown length) keeps the work's folder.
        assert qm._work_dir_for(work, [155.0]) == work
        assert qm._work_dir_for(work, []) == work
        # "(2)" already holds the 180 s cut: that is this work's folder.
        (tmp_path / "Studio Date (2)").mkdir()
        (tmp_path / "Studio Date (2)" / "Studio Date.mp4").write_bytes(_mp4(180.3))
        assert qm._work_dir_for(work, [180.35]) == tmp_path / "Studio Date (2)"


class TestLibraryAlreadyHolds:
    """A video the library holds is not fetched again, whatever sent it."""

    def _setup(self, tmp_path, monkeypatch):
        from unittest.mock import MagicMock
        lib_root = tmp_path / "lib"
        work = lib_root / "studio-garden-party-4k-full-animation"
        work.mkdir(parents=True)
        (work / "studio-garden-party-4k-full-animation.mp4").write_bytes(_mp4(155.7) + bytes(2_000_000))
        (work / "studio-garden-party-4k-full-animation.funscript").write_bytes(b'{"actions":[]}')
        other = lib_root / "Studio Date"
        other.mkdir()
        (other / "Studio Date.mp4").write_bytes(_mp4(60.0) + bytes(1_500_000))
        qm = QueueManager()
        monkeypatch.setattr(qm, "_library_dirs", lambda: [lib_root])
        settings = MagicMock(merge_into_library=True, vr_versions="flat")
        monkeypatch.setattr("funpairdl.persistence.settings.Settings.load", lambda *a, **k: settings)
        return qm, lib_root, work, other

    def _pair(self, tmp_path, name, video_name, size, duration=0.0, scripts=("s.funscript",)):
        pair = Pair(name=name)
        pair.output_dir = str(tmp_path / "dl" / name)
        v = PairItem(url="https://pd/u/v", filename=video_name, file_type=FileType.VIDEO, total_bytes=size)
        v.duration = duration
        pair.items = [v] + [PairItem(url=f"https://pd/u/{s}", filename=s, file_type=FileType.FUNSCRIPT)
                            for s in scripts]
        return pair

    def test_same_bytes_anywhere_in_the_library(self, tmp_path, monkeypatch):
        qm, _root, _work, other = self._setup(tmp_path, monkeypatch)
        size = (other / "Studio Date.mp4").stat().st_size
        pair = self._pair(tmp_path, "Whatever Name", "x.mp4", size)
        assert asyncio.run(qm._skip_library_copies(pair)) is False
        assert [i.filename for i in pair.items] == ["s.funscript"]
        assert pair.output_dir == str(other)

    def test_another_encode_of_the_same_length_under_a_slug_folder(self, tmp_path, monkeypatch):
        qm, _root, work, _other = self._setup(tmp_path, monkeypatch)
        pair = self._pair(tmp_path, "[Studio] Garden Party", "[Studio] Garden Party.mp4", 9_999_999, 155.5)
        asyncio.run(qm._skip_library_copies(pair))
        assert pair.output_dir == str(work)
        assert all(i.file_type == FileType.FUNSCRIPT for i in pair.items)

    def test_another_length_is_another_video(self, tmp_path, monkeypatch):
        qm, _root, _work, _other = self._setup(tmp_path, monkeypatch)
        pair = self._pair(tmp_path, "[Studio] Garden Party", "[Studio] Garden Party.mp4", 9_999_999, 180.4)
        asyncio.run(qm._skip_library_copies(pair))
        assert any(i.file_type == FileType.VIDEO for i in pair.items)

    def test_a_sibling_loop_of_another_number_is_another_video(self, tmp_path, monkeypatch):
        qm, root, _work, _other = self._setup(tmp_path, monkeypatch)
        sib = root / "Maker Sound Warning-1209955_loop"
        sib.mkdir()
        (sib / "Maker Sound Warning-1209955_loop.mp4").write_bytes(_mp4(48.0) + bytes(1_200_000))
        pair = self._pair(tmp_path, "Maker-1221177_loop", "Maker-1221177_loop.mp4", 9_999_999, 48.0)
        asyncio.run(qm._skip_library_copies(pair))
        assert any(i.file_type == FileType.VIDEO for i in pair.items)

    def test_video_only_pair_is_done(self, tmp_path, monkeypatch):
        qm, _root, _work, other = self._setup(tmp_path, monkeypatch)
        pair = self._pair(tmp_path, "x", "x.mp4", (other / "Studio Date.mp4").stat().st_size, scripts=())
        assert asyncio.run(qm._skip_library_copies(pair)) is True

    def test_off_when_the_setting_is(self, tmp_path, monkeypatch):
        qm, _root, _work, other = self._setup(tmp_path, monkeypatch)
        from funpairdl.persistence.settings import Settings
        Settings.load().merge_into_library = False
        pair = self._pair(tmp_path, "x", "x.mp4", (other / "Studio Date.mp4").stat().st_size)
        assert asyncio.run(qm._skip_library_copies(pair)) is False
        assert any(i.file_type == FileType.VIDEO for i in pair.items)


def test_a_scriptless_sequel_named_in_kana_joins_its_work():
    a = PairItem(url="https://pd/u/a", filename="花園のリズム【春香、夏美】.mp4", file_type=FileType.VIDEO)
    b = PairItem(url="https://pd/u/b", filename="花園のリズムpart2【秋子、冬子】.mp4", file_type=FileType.VIDEO)
    s = _vi("花園のリズム【春香、夏美】.funscript", FileType.FUNSCRIPT)
    groups = QueueManager().plan_bundle_split(
        [a, b, s], None, "T", durations={a.url: 78.0, b.url: 78.0, s.url: 76.7})
    # One work either way: no split, or one group holding both videos.
    assert groups is None or (len(groups) == 1 and len(groups[0]["videos"]) == 2)


def test_a_packs_cover_image_is_no_video(tmp_path):
    qm = QueueManager(download_dir=tmp_path)
    pair = qm.add_pair(name="Garden Party", video_urls=["https://mega.nz/f/v", "https://mega.nz/f/j"],
                       script_urls=[], filenames={"https://mega.nz/f/v": "Garden Party.mp4",
                                                  "https://mega.nz/f/j": "cover.jpg"})
    kinds = {i.filename: i.file_type for i in pair.items}
    assert kinds == {"Garden Party.mp4": FileType.VIDEO, "cover.jpg": FileType.OTHER}


def test_subtitles_and_a_dub_track_beside_videos_are_no_videos(tmp_path):
    qm = QueueManager(download_dir=tmp_path)
    urls = ["https://pd/u/v", "https://pd/u/s", "https://pd/u/a"]
    pair = qm.add_pair(name="Show", video_urls=urls, script_urls=[],
                       filenames=dict(zip(urls, ["Show_1080P.mp4", "Show_ENSUB.srt", "Show_ENDUB.aac"])))
    kinds = {i.filename: i.file_type for i in pair.items}
    assert kinds == {"Show_1080P.mp4": FileType.VIDEO, "Show_ENSUB.srt": FileType.OTHER,
                     "Show_ENDUB.aac": FileType.OTHER}


def test_an_avif_cover_and_an_editor_project_beside_the_video_are_one_work(tmp_path):
    qm = QueueManager(download_dir=tmp_path)
    urls = ["https://pd/u/v", "https://pd/u/i", "https://pd/u/p"]
    pair = qm.add_pair(name="Work", video_urls=urls, script_urls=["https://pd/u/s"],
                       filenames={**dict(zip(urls, ["work 123.mp4", "work 123.avif", "work 123.ofsp"])),
                                  "https://pd/u/s": "work 123.funscript"})
    kinds = {i.filename: i.file_type for i in pair.items}
    assert kinds == {"work 123.mp4": FileType.VIDEO, "work 123.avif": FileType.OTHER,
                     "work 123.ofsp": FileType.OTHER, "work 123.funscript": FileType.FUNSCRIPT}
    assert qm._auto_split_bundle_pair(pair) is None


def test_an_audio_only_post_keeps_its_audio(tmp_path):
    qm = QueueManager(download_dir=tmp_path)
    pair = qm.add_pair(name="Voice", video_urls=["https://pd/u/a"], script_urls=[],
                       filenames={"https://pd/u/a": "Voice.mp3"})
    assert [i.file_type for i in pair.items] == [FileType.VIDEO]


def test_each_episodes_subtitles_go_with_its_episode():
    items, durations = [], {}
    for n in (1, 2):
        items += [PairItem(url=f"https://pd/u/v{n}", filename=f"Show e0{n}_SBS.mkv", file_type=FileType.VIDEO),
                  _vi(f"Show e0{n}_SBS.funscript", FileType.FUNSCRIPT),
                  PairItem(url=f"https://pd/u/s{n}", filename=f"Show e0{n}_SBS.ass", file_type=FileType.OTHER)]
    groups = QueueManager().plan_bundle_split(items, None, "Show")
    by_name = {g["name"]: [o.filename for o in g["others"]] for g in groups}
    assert by_name == {"Show e01_SBS": ["Show e01_SBS.ass"], "Show e02_SBS": ["Show e02_SBS.ass"]}


def test_a_token_dead_heat_goes_to_the_video_of_the_scripts_length():
    full = PairItem(url="https://tube/v/1", filename="Hana Full.mp4", file_type=FileType.VIDEO)
    loop = PairItem(url="https://tube/v/2", filename="Hana Loop.mp4", file_type=FileType.VIDEO)
    other = PairItem(url="https://tube/v/3", filename="Mira Full.mp4", file_type=FileType.VIDEO)
    s = _vi("Studio Hana Ride.funscript", FileType.FUNSCRIPT)
    groups = QueueManager().plan_bundle_split(
        [full, loop, other, s], None, "T",
        durations={full.url: 63.2, loop.url: 31.0, other.url: 63.2, s.url: 63.2})
    g = next(g for g in groups if g["scripts"])
    assert g["videos"][0] is full


def test_guessed_pairings_of_one_length_are_one_work():
    a = PairItem(url="https://pd/u/a", filename="Lumi Taming 4K60FPS.mp4", file_type=FileType.VIDEO)
    b = PairItem(url="https://tube/v/b", filename="[Studio] Garden Lumi POV 1080p.mp4", file_type=FileType.VIDEO)
    s1 = _vi("LumiRide (Hardcore).funscript", FileType.FUNSCRIPT)
    s2 = _vi("LumiRide (Normal).funscript", FileType.FUNSCRIPT)
    groups = QueueManager().plan_bundle_split(
        [a, b, s1, s2], None, "Studio - Lumi Ride",
        durations={a.url: 40.0, b.url: 40.0, s1.url: 40.04, s2.url: 40.04})
    assert groups is not None and len(groups) == 1
    assert len(groups[0]["videos"]) == 2 and len(groups[0]["scripts"]) == 2


def test_guessed_renders_stay_one_work_beside_another_work_of_the_post():
    # Four outfit renders of one animation, two takes of its script (plain,
    # Handy2) named after neither, and a reply's compilation with a script of
    # its name. The compilation kept the renders apart and the two scripts
    # were dealt to two renders by position.
    folder = "https://mega.nz/folder/mockmeg#k/file/"
    renders = [PairItem(url=folder + f"r{i}", filename=f"[MockStudio] Heroine - Table ({tag}) [Extended].mp4",
                        file_type=FileType.VIDEO)
               for i, tag in enumerate(["outfit3", "outfit2", "nude", "outfit1"])]
    comp = PairItem(url="https://gofile.io/d/mockcomp", filename="MockStudio Heroine - Table compilation.mp4",
                    file_type=FileType.VIDEO)
    s1 = _vi("MockStudio Heroine - Table Extended.funscript", FileType.FUNSCRIPT)
    s2 = _vi("(Handy2) MockStudio Heroine - Table Extended.funscript", FileType.FUNSCRIPT)
    sc = _vi("MockStudio Heroine - Table compilation.funscript", FileType.FUNSCRIPT)
    durations = {**{r.url: 192.0 for r in renders}, s1.url: 192.33, s2.url: 192.37,
                 comp.url: 153.9, sc.url: 153.9}
    groups = QueueManager().plan_bundle_split(
        [*renders, comp, s1, s2, sc], None, "[MockStudio] Heroine - Table [+Extended version]",
        durations=durations)
    assert groups is not None and len(groups) == 2
    work = next(g for g in groups if len(g["videos"]) == 4)
    assert {s.url for s in work["scripts"]} == {s1.url, s2.url}
    assert work["name"] == "[MockStudio] Heroine - Table [Extended]"


class TestLowSpace:
    """New downloads wait while the disk they write to is short of free
    space; the user can let them go on until it has room again."""

    def _qm(self, monkeypatch, free, total=1000, seen=None):
        import shutil
        import funpairdl.core.queue_manager as qmod

        def usage(path):
            if seen is not None:
                seen.append(str(path))
            return shutil._ntuple_diskusage(total, total - free, free)
        monkeypatch.setattr(qmod, "drive_usage", usage)
        return QueueManager(download_dir=Path("F:/Lib"))

    def test_a_disk_under_the_limit_is_reported(self, monkeypatch):
        info = self._qm(monkeypatch, free=100)._low_space_for(Pair(name="w"), 15)
        assert info["drive"] == "F:\\" and info["percent"] == 10.0 and info["min_percent"] == 15

    def test_enough_room_or_the_limit_off_holds_nothing(self, monkeypatch):
        assert self._qm(monkeypatch, free=200)._low_space_for(Pair(name="w"), 15) is None
        assert self._qm(monkeypatch, free=10)._low_space_for(Pair(name="w"), 0) is None

    def test_the_pairs_own_folder_decides_the_disk(self, monkeypatch):
        seen = []
        qm = self._qm(monkeypatch, free=100, seen=seen)
        pair = Pair(name="w")
        pair.output_dir = r"H:\Lib\Work"
        assert qm._low_space_for(pair, 15)["drive"] == "H:\\"
        assert seen == [r"H:\Lib\Work"]

    def test_download_anyway_lasts_until_the_disk_has_room(self, monkeypatch):
        qm = self._qm(monkeypatch, free=100)
        events = []
        qm.on_low_space = events.append
        info = qm._low_space_for(Pair(name="w"), 15)
        qm._set_low_space(info)
        qm.allow_low_space()
        qm._set_low_space(dict(info))  # still short: no new notice, still allowed
        assert qm.low_space_allowed and events == [info, info]
        qm._set_low_space(None)
        assert not qm.low_space_allowed and events == [info, info, None]

    def test_the_pump_holds_a_pair_until_allowed(self, monkeypatch):
        from funpairdl.persistence.settings import Settings
        qm = self._qm(monkeypatch, free=50)
        settings = Settings(min_free_space_percent=15, max_concurrent_pairs=2)
        monkeypatch.setattr("funpairdl.persistence.settings.Settings.load", lambda *a, **k: settings)
        started = []

        async def run(pair):
            started.append(pair.name)
        monkeypatch.setattr(qm, "_run_pair_safe", run)
        pair = Pair(name="w")
        qm.pairs.append(pair)
        events = []
        qm.on_low_space = events.append

        async def scenario():
            qm._running = True
            pump = asyncio.ensure_future(qm._pump())
            await asyncio.sleep(0.05)
            held = (list(started), pair.state, len(events))
            qm.allow_low_space()
            await asyncio.sleep(0.05)
            qm._running = False
            qm._pump_wake.set()
            await pump
            return held
        held = asyncio.run(scenario())
        assert held == ([], PairState.QUEUED, 1)
        assert started == ["w"] and pair.state == PairState.DOWNLOADING


class TestLongHostTitles:
    """A booru titles a video by its hundred tags; the file must keep its
    extension (two derpibooru webm files were saved as "…(Complete)" and
    "…(Complete).ai, fluttershy, …")."""

    TITLE = "#1000101 - explicit, ai voice, artist_mock, fifteen.ai, " + "tag, " * 60 + "end"

    def test_a_cut_name_keeps_its_extension(self):
        from funpairdl.utils.filename import sanitize_filename
        name = sanitize_filename(self.TITLE + ".webm")
        assert len(name) <= 200 and name.endswith(".webm") and not name.endswith(",.webm")
        assert sanitize_filename("x" * 300) == "x" * 200

    def test_a_video_without_a_video_extension_takes_its_hosts(self):
        item = PairItem(url="https://booru.example/images/1000101", filename="w", file_type=FileType.VIDEO)
        item.resolved_url = "https://cdn.example/img/2026/1/1/1000101/full.webm"
        assert QueueManager._video_suffix(item, Path("Work (Complete).ai, fluttershy, tag")) == ".webm"
        assert QueueManager._video_suffix(item, Path("Work (Complete)")) == ".webm"
        assert QueueManager._video_suffix(item, Path("Work.mkv")) == ".mkv"
        item.resolved_url = ""
        assert QueueManager._video_suffix(item, Path("Work (Complete)")) == ".mp4"


class TestOneLinkOneFile:
    def test_a_link_sent_in_two_groups_is_fetched_once(self):
        # A post's "video and script download" archive went in as the work's
        # file and again in a script group: fetched twice, the second copy
        # was filed as "<Work> (Alt 2).funscript".
        qm = QueueManager()
        arc = "https://pixeldrain.com/u/MkArc001"
        pair = qm.add_pair(
            name="Mock Work",
            groups=[
                {"name": "Main", "video_urls": [arc], "script_urls": ["https://h/mock.funscript"],
                 "filenames": {arc: "Mock Work.rar"}},
                {"name": "Alt 2", "script_urls": [arc]},
            ],
        )
        assert [i.url for i in pair.items].count(arc) == 1
        kept = next(i for i in pair.items if i.url == arc)
        assert kept.group == "Main" and kept.filename == "Mock Work.rar"

    def test_a_video_fallback_sent_as_a_script_is_not_a_script(self):
        # The post's "video and script download" archive was the video's
        # fallback and also an external script in another group: saved as
        # "<Work> (rar).funscript".
        qm = QueueManager()
        arc = "https://pixeldrain.com/u/MkArc002"
        vid = "https://video.example/v/mock2"
        pair = qm.add_pair(
            name="Mock Work 2",
            groups=[
                {"name": "Main", "video_urls": [vid], "script_urls": ["https://h/mock2.funscript"],
                 "alternates": {vid: [arc]}},
                {"name": "Alt 1", "script_urls": [arc]},
            ],
        )
        assert [i.url for i in pair.items] == [vid, "https://h/mock2.funscript"]
        assert pair.items[0].alternates == [arc]
