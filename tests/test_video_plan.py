"""plan_videos: one download per video, fallbacks for its mirrors and
re-encodes, variants on their own, ambiguities surfaced."""
from funpairdl.core.video_plan import Prefs, VideoSpec, plan_videos


def _v(url, name="", source="OP", size=0, height=0, duration=0.0, priority=5.0, failed=False):
    return VideoSpec(url=url, name=name, source=source, size=size, height=height,
                     duration=duration, priority=priority, failed=failed)


def _group_of(res, url):
    return next(g for g in res["groups"] if url in g["members"])


class TestMirrorsAndReencodes:
    def test_smallest_qualifying_wins_and_others_are_fallbacks(self):
        res = plan_videos([
            _v("https://rule34video.com/video/1/work-title/", "work-title", height=1080, size=300_000_000),
            _v("https://pixeldrain.com/u/aaaa1111", "Work Title [4K].mp4", size=900_000_000),
            _v("https://pixeldrain.com/u/bbbb2222", "Work Title [1080p] small.mp4", size=90_000_000, source="comment"),
        ], Prefs(pick_mode="smallest", min_resolution="1080"))
        assert len(res["groups"]) == 1
        g = res["groups"][0]
        assert g["kind"] == "primary"
        assert g["chosen"] == "https://pixeldrain.com/u/bbbb2222"
        assert set(g["alternates"]) == {"https://rule34video.com/video/1/work-title/",
                                        "https://pixeldrain.com/u/aaaa1111"}
        assert res["roles"]["https://pixeldrain.com/u/bbbb2222"] == "chosen"
        assert res["roles"]["https://pixeldrain.com/u/aaaa1111"] == "alternate"
        assert res["ambiguous"] == []

    def test_below_floor_loses_to_a_bigger_qualifying_file(self):
        res = plan_videos([
            _v("https://h/a", "Work 720p.mp4", size=50, height=720),
            _v("https://h/b", "Work 1080p.mp4", size=200, height=1080),
        ], Prefs(pick_mode="smallest", min_resolution="1080"))
        assert res["groups"][0]["chosen"] == "https://h/b"

    def test_best_quality_prefers_height_then_size(self):
        res = plan_videos([
            _v("https://h/a", "Work 1080p.mp4", size=200, height=1080),
            _v("https://h/b", "Work 4K.mp4", size=900, height=2160),
            _v("https://h/c", "Work 4K.mp4", size=950, height=2160, source="comment"),
        ], Prefs(pick_mode="best_quality", min_resolution="best"))
        g = res["groups"][0]
        assert g["chosen"] == "https://h/c"
        assert g["alternates"] == ["https://h/b", "https://h/a"]

    def test_identical_names_on_two_hosts_are_mirrors(self):
        res = plan_videos([
            _v("https://pixeldrain.com/u/aaaa1111", "Work.mp4", size=100),
            _v("https://mega.nz/file/x#y", "Work.mp4", size=100),
        ])
        g = res["groups"][0]
        assert g["members"] == {"https://pixeldrain.com/u/aaaa1111": "chosen",
                                "https://mega.nz/file/x#y": "mirror"}


class TestVariants:
    def test_outfit_tags_are_variants_each_downloaded(self):
        res = plan_videos([
            _v("https://pixeldrain.com/u/aaaa1111", "[Auth] Work (nude).mp4", size=100),
            _v("https://pixeldrain.com/u/bbbb2222", "[Auth] Work (stockings).mp4", size=100),
        ])
        kinds = sorted((g["kind"], g["tag"]) for g in res["groups"])
        assert kinds == [("primary", ""), ("variant", "stockings")]
        assert res["roles"]["https://pixeldrain.com/u/bbbb2222"] == "variant"

    def test_other_character_in_a_comment_is_a_variant(self):
        res = plan_videos([
            _v("https://h/op", "Work Title.mp4", size=100, duration=120.0),
            _v("https://h/c", "Work Title Mockgan.mp4", size=100, duration=120.0, source="comment"),
        ])
        g = _group_of(res, "https://h/c")
        assert g["kind"] == "variant" and g["tag"].lower() == "mockgan"

    def test_different_length_is_a_different_cut(self):
        res = plan_videos([
            _v("https://h/op", "Work.mp4", duration=120.0),
            _v("https://h/c", "Work.mp4", duration=200.0, source="comment"),
        ])
        assert _group_of(res, "https://h/c")["kind"] == "variant"

    def test_variant_with_its_own_mirror(self):
        res = plan_videos([
            _v("https://h/op", "Work.mp4", size=100),
            _v("https://h/v1", "Work (nude).mp4", size=300),
            _v("https://h/v2", "Work (nude) small.mp4", size=100, source="comment"),
        ])
        g = _group_of(res, "https://h/v1")
        assert g["kind"] == "variant" and g["chosen"] == "https://h/v2"
        assert g["alternates"] == ["https://h/v1"]


class TestAmbiguousAndUnrelated:
    def test_version_word_is_ambiguous_and_defaults_to_reencode(self):
        res = plan_videos([
            _v("https://h/op", "Work.mp4", size=300),
            _v("https://h/c", "Work v2.mp4", size=100, source="comment"),
        ], Prefs(encode_vs_variant="ask"))
        assert [a["url"] for a in res["ambiguous"]] == ["https://h/c"]
        assert res["roles"]["https://h/c"] == "ambiguous"
        # Until answered it rides as a fallback of the primary.
        assert res["groups"][0]["chosen"] == "https://h/op"

    def test_decision_variant_makes_its_own_group(self):
        vids = [_v("https://h/op", "Work.mp4", size=300),
                _v("https://h/c", "Work v2.mp4", size=100, source="comment")]
        res = plan_videos(vids, Prefs(encode_vs_variant="ask"), decisions={"https://h/c": "variant"})
        assert res["ambiguous"] == []
        assert _group_of(res, "https://h/c")["kind"] == "variant"

    def test_preference_reencode_answers_without_asking(self):
        vids = [_v("https://h/op", "Work.mp4", size=300),
                _v("https://h/c", "Work v2.mp4", size=100, source="comment")]
        res = plan_videos(vids, Prefs(pick_mode="smallest", encode_vs_variant="reencode"))
        assert res["ambiguous"] == []
        assert res["groups"][0]["chosen"] == "https://h/c"

    def test_comment_video_of_another_work_is_unrelated(self):
        res = plan_videos([
            _v("https://h/op", "Work Title.mp4"),
            _v("https://h/c", "Something Else Entirely.mp4", source="comment"),
        ])
        assert res["roles"]["https://h/c"] == "unrelated"
        assert _group_of(res, "https://h/c")["kind"] == "unrelated"

    def test_comment_video_is_the_work_when_op_has_none(self):
        res = plan_videos([_v("https://h/c", "Work.mp4", source="comment")])
        assert res["roles"]["https://h/c"] == "chosen"

    def test_two_op_works_stay_two_primaries(self):
        res = plan_videos([
            _v("https://h/a", "Alpha.mp4"),
            _v("https://h/b", "Beta.mp4"),
        ])
        assert sorted(g["kind"] for g in res["groups"]) == ["primary", "primary"]


class TestNumberedSeries:
    def test_numbered_parts_are_separate_works(self):
        res = plan_videos([
            _v("https://h/4", "[Auth] Diary 04.mp4"),
            _v("https://h/1", "[Auth] Diary 01.mp4"),
            _v("https://h/2", "[Auth] Diary 02.mp4"),
        ])
        assert res["ambiguous"] == []
        assert sorted(g["kind"] for g in res["groups"]) == ["primary"] * 3
        assert all(res["roles"][u] == "chosen" for u in ("https://h/1", "https://h/2", "https://h/4"))

    def test_a_comment_reencode_of_one_part_follows_its_number(self):
        res = plan_videos([
            _v("https://h/1", "Diary 01.mp4", size=300),
            _v("https://h/2", "Diary 02.mp4", size=300),
            _v("https://h/c", "Diary 02 1080p.mp4", size=90, source="comment"),
        ])
        g = _group_of(res, "https://h/c")
        assert g["kind"] == "primary" and g["chosen"] == "https://h/c"
        assert g["alternates"] == ["https://h/2"]

    def test_lone_number_is_still_a_question(self):
        res = plan_videos([
            _v("https://h/a", "Work.mp4", size=300),
            _v("https://h/b", "Work 2.mp4", size=100, source="comment"),
        ])
        assert [a["url"] for a in res["ambiguous"]] == ["https://h/b"]


class TestNamesBeatSlugs:
    def test_probed_titles_with_tags_make_variants_even_when_slugs_differ(self):
        res = plan_videos([
            _v("https://rule34video.com/video/1/4k-nude-work-auth/", "(4K/Nude) Work [Auth]"),
            _v("https://rule34video.com/video/2/4k-thighs-work-auth/", "(4K/Thighs) Work [Auth]"),
        ])
        kinds = sorted(g["kind"] for g in res["groups"])
        assert kinds == ["primary", "variant"]


class TestCoreAliasing:
    def test_slug_with_an_extra_tag_word_joins_the_titled_work(self):
        # The probed title drops "[HMV]"; the third link never probed and its
        # slug keeps the word. Still one video, three sources.
        res = plan_videos([
            _v("https://rule34video.com/video/1/hmv-channel-work-auth/", "[HMV] Channel Work - Auth", size=100),
            _v("https://www.iwara.tv/video/abc123def/hmv-channel-work-auth", "[HMV] Channel Work - Auth", size=120),
            _v("https://pmvhaven.com/video/hmv-channel-work-auth_0123456789abcdef01234567?from=", "", priority=9),
        ])
        assert len(res["groups"]) == 1
        g = res["groups"][0]
        assert g["chosen"] == "https://rule34video.com/video/1/hmv-channel-work-auth/"
        assert len(g["alternates"]) == 2


class TestDeadLinks:
    def test_live_mirror_wins_over_a_smaller_dead_one(self):
        res = plan_videos([
            _v("https://h/dead", "Work.mp4", size=10, failed=True),
            _v("https://h/live", "Work.mp4", size=500),
        ], Prefs(pick_mode="smallest"))
        g = res["groups"][0]
        assert g["chosen"] == "https://h/live"
        assert res["roles"]["https://h/dead"] == "alternate"

    def test_video_with_only_dead_links_is_dead(self):
        res = plan_videos([
            _v("https://www.the-joi-database.com/watch/aaaa1111bbbb2222", "", failed=True),
        ])
        assert res["roles"] == {"https://www.the-joi-database.com/watch/aaaa1111bbbb2222": "dead"}
        g = res["groups"][0]
        assert g["dead"] is True and g["chosen"] == ""

    def test_dead_link_is_never_an_open_question(self):
        res = plan_videos([
            _v("https://h/op", "Work.mp4", size=300),
            _v("https://h/c", "Work v2.mp4", size=100, source="comment", failed=True),
        ], Prefs(encode_vs_variant="ask"))
        assert res["ambiguous"] == []
        assert res["groups"][0]["chosen"] == "https://h/op"

    def test_dead_reference_does_not_block_a_live_link(self):
        res = plan_videos([
            _v("https://h/a", "Work.mp4", failed=True),
            _v("https://h/b", "Work 1080p.mp4", size=100),
        ])
        assert res["roles"]["https://h/b"] == "chosen"


class TestCredits:
    def test_creator_tag_on_a_host_title_is_the_same_video(self):
        vids = [
            _v("https://mega.nz/file/x#y", "Garden Party - Night Shift.mp4", size=22_000_000),
            _v("https://rule34video.com/video/1/garden-party-night-shift-creator/",
               "Garden Party Night Shift [Creator]", size=22_000_000, height=1080),
        ]
        res = plan_videos(vids, credits=["Creator"])
        assert len(res["groups"]) == 1
        assert sorted(res["roles"].values()) == ["alternate", "chosen"]

    def test_without_credits_the_tag_still_reads_as_a_variant(self):
        vids = [
            _v("https://h/a", "Work.mp4", size=100),
            _v("https://h/b", "Work [Creator]", size=100),
        ]
        res = plan_videos(vids)
        assert res["roles"]["https://h/b"] == "variant"


def _p(url, name, pack="https://pixeldrain.com/l/packid01", size=100, source="OP"):
    return VideoSpec(url=url, name=name, source=source, size=size, pack=pack)


class TestPacks:
    def test_each_streaming_link_joins_the_pack_file_it_names(self):
        # A scripter's collection: one character by several studios, each
        # animation in the pack and again on a streaming site.
        res = plan_videos([
            _p("https://pd/u/f1", "[StudioA] Heroine Nova.mp4", size=200),
            _p("https://pd/u/f2", "[FortyTwo3D] Heroine Nova.mp4", size=100),
            _p("https://pd/u/f3", "[StudioA] The Captain Heroine Nova.mp4", size=50),
            _v("https://tube/v/1", "[StudioA][4K] Heroine Nova Full Animation", size=900),
            _v("https://tube/v/2", "Heroine Nova [FortyTwo3D]", size=900),
            _v("https://tube/v/3", "THE CAPTAIN HEROINE NOVA [StudioA]", size=900),
        ], Prefs(pick_mode="smallest", min_resolution="1080"))
        for pack_file, link in [("https://pd/u/f1", "https://tube/v/1"),
                                ("https://pd/u/f2", "https://tube/v/2"),
                                ("https://pd/u/f3", "https://tube/v/3")]:
            g = _group_of(res, pack_file)
            assert link in g["members"], (pack_file, g)
            assert g["chosen"] == pack_file
            assert res["roles"][link] == "alternate"

    def test_links_of_other_lengths_are_no_copies_of_a_lengthless_pack_file(self):
        # Three scenes of a work linked by the OP (33 / 30 / 45 s) and a
        # reply's folder file "(Maker) Work.mp4" of unknown length: the
        # file anchors them by name, but three lengths are three videos.
        res = plan_videos([
            _v("https://tube/v/1", "Heroine Vale cowgirl", duration=33.387),
            _v("https://tube/v/2", "Heroine Vale Doggystyle [Maker]", duration=30.102),
            _v("https://tube/v/3", "Heroine Vale [Maker]", duration=45.099),
            _p("https://pd/f/1", "(Maker) Heroine Vale.mp4", source="comment"),
        ], Prefs(), scripts=[{"name": "(Maker) Heroine Vale Cowgirl.funscript", "duration": 33.408},
                             {"name": "(Maker) Heroine Vale Doggy.funscript", "duration": 30.05},
                             {"name": "(Maker) Heroine Vale Mating Press.funscript", "duration": 45.12}])
        groups = [_group_of(res, u) for u in ("https://tube/v/1", "https://tube/v/2", "https://tube/v/3")]
        assert len({id(g) for g in groups}) == 3          # three videos, none a copy of another
        assert all(g["chosen"] for g in groups)            # each one downloads
        assert res["roles"]["https://tube/v/1"] == "variant"
        assert res["roles"]["https://tube/v/2"] == "variant"
        # the link known to fit the third script goes before the folder
        # file of unknown length (it was the scenes back to back)
        assert res["roles"]["https://tube/v/3"] == "chosen"
        assert res["roles"]["https://pd/f/1"] == "alternate"

    def test_slug_named_pack_file_keeps_the_tag_words(self):
        res = plan_videos([
            _p("https://pd/u/s1", "studiox-pip-ember-alt-scene-2-no-wm-4k_2160p.mp4"),
            _p("https://pd/u/s2", "moss-ember-alt-scene-2-no-watermark-4k_2160p.mp4"),
            _v("https://tube/v/s1", "[StudioX] Pip (Ember alt) scene 2: NO WM - 4K", size=900),
            _v("https://tube/v/s2", "[StudioX] Moss (Ember alt) scene 2: NO WM 4K", size=900),
        ], Prefs())
        assert res["roles"]["https://tube/v/s1"] == "alternate"
        assert res["roles"]["https://tube/v/s2"] == "alternate"
        assert _group_of(res, "https://tube/v/s1")["chosen"] == "https://pd/u/s1"
        assert _group_of(res, "https://tube/v/s2")["chosen"] == "https://pd/u/s2"

    def test_two_encodes_in_a_pack_are_one_video(self):
        res = plan_videos([
            _p("https://pd/u/c1", "[Studio] Garden Party (1-3) uncompressed.mp4", size=1800, source="comment"),
            _p("https://pd/u/c2", "[Studio] Garden Party (1-3).mp4", size=900, source="comment"),
        ], Prefs(pick_mode="smallest"))
        g = _group_of(res, "https://pd/u/c1")
        assert g["chosen"] == "https://pd/u/c2"
        assert g["alternates"] == ["https://pd/u/c1"]


class TestNamesAndLengths:
    def test_a_host_title_that_is_only_its_id_falls_back_to_the_slug(self):
        res = plan_videos([
            _v("https://tube.example/videos/1/garden-party-2020-night-shift/", failed=True),
            _v("https://tube.example/74abc/video/garden+party+2020+night+shift60fps", "74abc",
               source="comment", height=720),
        ], Prefs())
        assert res["roles"]["https://tube.example/74abc/video/garden+party+2020+night+shift60fps"] == "chosen"

    def test_dead_op_page_is_a_fallback_of_the_live_comment_copy(self):
        res = plan_videos([
            _v("https://artist.example/films/stream-vid-garden-party", failed=True),
            _v("https://tube.example/video/9/garden-party-artist/", "Garden Party [Artist]",
               source="comment", height=2160),
        ], Prefs())
        assert res["roles"]["https://tube.example/video/9/garden-party-artist/"] == "chosen"
        assert res["roles"]["https://artist.example/films/stream-vid-garden-party"] == "alternate"

    def test_one_exact_length_under_unrelated_host_titles_is_one_video(self):
        res = plan_videos([
            _v("https://booru.example/view?id=1", "Booru - If it exists / tag one, tag two / 1 (1)", duration=727.6),
            _v("https://dev.example/r/2", "Clip (Sound) Booru Video #2 | Dev (1)", duration=727.62),
        ], Prefs())
        assert len([g for g in res["groups"] if g.get("chosen")]) == 1

    def test_ids_and_words_with_digits(self):
        from funpairdl.core.video_plan import _is_id
        assert _is_id("gu6l8lwb")
        assert _is_id("zfmgl9bq")
        assert _is_id("a1b2c3d4")
        assert not _is_id("fortytwo3d")
        assert not _is_id("studio2025")


class TestRenders:
    """One video offered as a 2D and a VR render (and passthrough)."""

    def _vids(self):
        return [
            _v("https://mega.nz/file/flat", "Garden Party.mp4", size=1_260, duration=160.0),
            _p("https://mega.nz/folder/x/file/vr", "Garden Party.mp4", size=1_480),
            _p("https://mega.nz/folder/x/file/pt", "Garden Party Passthrough.mp4", size=1_530),
        ]

    def _with_frames(self, vids):
        vids[0].width, vids[0].height = 3840, 2160
        for v in vids[1:]:
            v.width, v.height, v.duration = 7680, 3840, 160.0
        return vids

    def test_format_from_frame_or_name(self):
        from funpairdl.core.video_plan import video_format
        assert video_format(3840, 2160) == "flat"
        assert video_format(7680, 3840) == "vr"
        assert video_format(7680, 3840, "Work Passthrough.mp4") == "passthrough"
        assert video_format(2560, 1080) == "flat"          # cinema scope is no VR
        assert video_format(0, 0, "Work_LR_180.mp4") == "vr"
        assert video_format(0, 0, "Work.mp4") == ""

    def test_2d_only_by_default(self):
        res = plan_videos(self._with_frames(self._vids()), Prefs())
        assert res["roles"]["https://mega.nz/file/flat"] == "chosen"
        assert res["roles"]["https://mega.nz/folder/x/file/vr"] == "format"
        assert res["roles"]["https://mega.nz/folder/x/file/pt"] == "format"

    def test_vr_only(self):
        res = plan_videos(self._with_frames(self._vids()), Prefs(vr_versions="vr"))
        assert res["roles"]["https://mega.nz/folder/x/file/vr"] in ("chosen", "variant")
        assert res["roles"]["https://mega.nz/file/flat"] == "format"
        assert res["roles"]["https://mega.nz/folder/x/file/pt"] == "format"

    def test_all_renders_are_variants(self):
        res = plan_videos(self._with_frames(self._vids()), Prefs(vr_versions="all"))
        wanted = {u for u, r in res["roles"].items() if r in ("chosen", "variant")}
        assert wanted == {"https://mega.nz/file/flat", "https://mega.nz/folder/x/file/vr",
                          "https://mega.nz/folder/x/file/pt"}
        assert _group_of(res, "https://mega.nz/folder/x/file/vr")["tag"] == "VR"

    def test_same_name_renders_are_never_mirrors(self):
        # Without the frame sizes both "Garden Party.mp4" read as one video.
        res = plan_videos(self._with_frames(self._vids())[:2], Prefs(vr_versions="all"))
        assert res["roles"]["https://mega.nz/folder/x/file/vr"] != "alternate"


class TestPostEvidence:
    """The post's title, scripts and sequels as evidence."""

    def test_a_sequel_of_one_length_is_not_a_copy(self):
        res = plan_videos([
            _v("https://iw/v/1", "花園のリズム【春香、夏美】", duration=78.0),
            _v("https://iw/v/2", "花園のリズムpart2【秋子、冬子】", duration=78.0, source="comment"),
        ], Prefs(), scripts=[{"name": "花園のリズム【春香、夏美】.funscript", "duration": 76.7}])
        assert res["roles"]["https://iw/v/2"] != "alternate"

    def test_whole_second_host_and_slug_digits_are_one_video(self):
        res = plan_videos([
            _v("https://mega.nz/file/a", "brain-blob-hmv-studio3_1080p.mp4", duration=189.0, size=100),
            _v("https://tube/v/2", "BRAIN - Blob HMV | Studio", duration=189.963, size=900),
        ], Prefs())
        assert len([g for g in res["groups"] if g.get("chosen")]) == 1

    def test_a_title_word_one_host_adds_is_no_variant(self):
        res = plan_videos([
            _v("https://pd/u/a", "[Studio] Garden Party Progress - Night Shift.mp4", duration=197.248, size=100),
            _v("https://tube/v/b", "Night Shift - Garden Party (Sound)", duration=197.248, size=900),
        ], Prefs(), credits=["Studio"], title="[Studio] Garden Party Progress - Night Shift (Suggested)")
        assert len([g for g in res["groups"] if g.get("chosen")]) == 1

    def test_a_reply_rescues_a_dead_op_link(self):
        res = plan_videos([
            _v("https://ph/view?key=ph123", failed=True),
            _v("https://tube/v/9", "Garden Party Compilation With Sound - Tube Video", duration=1181.0, source="comment"),
        ], Prefs(), title="Garden Party Compilation",
            scripts=[{"name": "Garden Party Compilation With Sound.funscript", "duration": 1186.4}])
        assert res["roles"]["https://tube/v/9"] == "chosen"

    def test_a_reply_brings_the_video_of_an_unlinked_script(self):
        res = plan_videos([
            _v("https://up/a.mp4", "Night Shift Bunny.mp4", duration=272.0),
            _v("https://tube/v/7", "【Night Shift】ダブル動画", duration=85.7, source="comment"),
        ], Prefs(), scripts=[{"name": "Night Shift Bunny.funscript", "duration": 272},
                             {"name": "Night Shift Hands.funscript", "duration": 85}])
        assert res["roles"]["https://tube/v/7"] == "chosen"

    def test_a_reply_of_the_op_videos_length_stays_a_comment(self):
        # The OP's live video already covers the script: a reply's other
        # copy is no second work.
        res = plan_videos([
            _v("https://up/a.mp4", "Work.mp4", duration=272.0),
            _v("https://tube/v/7", "何か別の動画", duration=272.2, source="comment"),
        ], Prefs(), scripts=[{"name": "Work.funscript", "duration": 272}])
        assert res["roles"]["https://tube/v/7"] in ("unrelated", "alternate")

    def test_a_folder_file_and_a_host_copy_of_the_scripts_length_are_one_video(self):
        folder_file = _p("https://mega.nz/folder/x/file/v", "花園h.mp4", size=80)
        folder_file.duration = 116.0          # MEGA records whole seconds
        res = plan_videos([
            folder_file,
            _v("https://iw/v/1", "Garden 花園", duration=118.0),   # the host rounds up
        ], Prefs(), title="(multi-axis) Garden 花園",
            scripts=[{"name": "花園h.funscript", "duration": 116.6}])
        res_v = [g for g in res["groups"] if g.get("chosen")]
        assert len(res_v) == 1

    def test_two_copies_a_reply_brings_are_one_video(self):
        res = plan_videos([
            _v("https://ng/portal/view/1", failed=True),
            _v("https://pd/u/r", "Garden Night.mp4", duration=59.78, height=1920, source="comment"),
            _v("https://up/alternate/719_alternate_334.720p.mp4", duration=59.71, height=720, source="comment"),
        ], Prefs(), title="Garden Night - Artist",
            scripts=[{"name": "Garden night.funscript", "duration": 59.94}])
        assert [u for u, r in res["roles"].items() if r == "chosen"] == ["https://pd/u/r"]

    def test_a_reply_sequel_of_the_op_work_is_downloaded(self):
        res = plan_videos([
            _v("https://iw/v/1", "花園のリズム【春香】", duration=78.0),
            _v("https://iw/v/2", "花園のリズムpart2【秋子】", duration=78.0, source="comment"),
        ], Prefs(), scripts=[{"name": "花園のリズム【春香】.funscript", "duration": 76.7}])
        assert res["roles"]["https://iw/v/2"] in ("chosen", "variant")

    def test_a_folder_file_named_in_kana_takes_its_host_copy_and_not_the_sequels(self):
        res = plan_videos([
            _p("https://pd/u/p1", "花園のリズム【春香】.mp4", pack="https://pd/l/one"),
            _v("https://iw/v/1", "花園のリズム【春香】", duration=78.0),
            _p("https://pd/u/p2", "花園のリズムpart2【秋子】.mp4", pack="https://pd/l/two", source="comment"),
            _v("https://iw/v/2", "花園のリズムpart2【秋子】", duration=78.0, source="comment"),
        ], Prefs(), scripts=[{"name": "花園のリズム【春香】.funscript", "duration": 76.7}])
        assert _group_of(res, "https://iw/v/1") is _group_of(res, "https://pd/u/p1")
        assert _group_of(res, "https://iw/v/2") is _group_of(res, "https://pd/u/p2")
        assert _group_of(res, "https://pd/u/p1") is not _group_of(res, "https://pd/u/p2")

    def test_a_numbered_slug_copy_of_a_reply_is_a_mirror(self):
        res = plan_videos([
            _v("https://pd/u/r", "Garden Night.mp4", duration=59.78, source="comment"),
            _v("https://up/alternate/7194008_alternate_334950.720p.mp4", duration=59.71, source="comment"),
        ], Prefs(), title="Garden Night", scripts=[{"name": "Garden night.funscript", "duration": 59.9}])
        assert len([g for g in res["groups"] if g.get("chosen")]) == 1


class TestArchivesAndCharacters:
    def test_a_creator_archive_keeps_only_the_posts_work(self):
        pack = "https://mega.nz/folder/arc"
        names = ["OtherWorkCowgirl60FPS.mp4", "Lumi Taming 4K60FPS.mp4", "LumiDoggyVR8K60FPS.mp4",
                 "ThirdWorkVR8K.mp4", "LumiDriverAlt4K60FPS.mp4"]
        shapes = [(60, 3840, 2160, 900), (40, 3840, 2160, 250), (40, 8192, 4096, 320), (30, 8192, 4096, 260),
                  (40, 2160, 3840, 200)]
        vids = []
        for i, (n, (d, w, h, sz)) in enumerate(zip(names, shapes)):
            v = _p(f"https://mega.nz/folder/arc/file/{i}", n, pack=pack, size=sz)
            v.duration, v.width, v.height = d, w, h
            vids.append(v)
        link = _v("https://tube/v/1", "[Studio] Lumi Doggy POV Driver 1080p", duration=40.0, height=1080, size=40)
        link.width = 607                     # a portrait 1080p copy of the portrait render
        vids.append(link)
        res = plan_videos(vids, Prefs(), title="Studio - Lumi Doggy Flat and VR 8K",
                          scripts=[{"name": "LumiDoggy (Normal).funscript", "duration": 40.04}])
        r = res["roles"]
        assert r["https://mega.nz/folder/arc/file/0"] == "unrelated"     # another work of the archive
        assert r["https://mega.nz/folder/arc/file/3"] == "unrelated"
        assert r["https://mega.nz/folder/arc/file/2"] == "format"        # the VR render of the post's work
        assert r["https://mega.nz/folder/arc/file/1"] == "chosen"        # the landscape render
        assert r["https://tube/v/1"] == "chosen"                          # the portrait one, its small copy
        assert r["https://mega.nz/folder/arc/file/4"] == "alternate"

    def test_an_archive_whose_scripts_name_its_own_works_keeps_only_the_posts_work(self):
        # a scripter's whole share (each video beside its own script) linked
        # from one work's post: the folder's scripts name the folder's works,
        # not the post's — as they counted, 21 other works were "the post's"
        pack = "https://mega.nz/folder/all"
        files = [("garden-girls_1080p.mp4", 185), ("hana casting couch.mp4", 288),
                 ("mira-no-rules.mp4", 210), ("lumi-meets-monsters_720p.mp4", 180)]

        def folder(n):
            out = []
            for i, (name, d) in enumerate(files[:n]):
                v = _p(f"{pack}/file/{i}", name, pack=pack, size=100 + i)
                v.duration = d
                out.append(v)
            return out
        vids = folder(4) + [_v("https://r34v/video/1/lumi-meets-monsters/", "Lumi meets monsters | Studio",
                               duration=181.0)]
        own = {"name": "Lumi Meets Monsters_720p.funscript", "duration": 181.0}
        in_pack = [{"name": n, "duration": 0, "pack": True} for n in
                   ("garden-girls_1080p.funscript", "hana casting couch.funscript", "Mira No Rules.funscript")]
        r = plan_videos(vids, Prefs(), title="~Scripter~ Lumi meets monsters", scripts=[own] + in_pack)["roles"]
        assert [r[f"{pack}/file/{i}"] for i in range(3)] == ["unrelated"] * 3
        assert r["https://r34v/video/1/lumi-meets-monsters/"] == "chosen"
        assert r[f"{pack}/file/3"] == "alternate"
        # a folder post the title doesn't name a file of: its scripts still
        # say which files are works (a folder of renders, scripts inside)
        r = plan_videos(folder(3), Prefs(), title="My scripts so far", scripts=in_pack)["roles"]
        assert "unrelated" not in [r[f"{pack}/file/{i}"] for i in range(3)]

    def test_characters_of_one_length_keep_their_own_videos(self):
        vids = [_v(f"https://tube/v/{n}", n, duration=d) for n, d in [
            ("Hana Full", 63.211), ("Mira Full", 63.211), ("Hana Loop", 31.04), ("Mira Loop", 31.04),
            ("Guardsman (Series… Video #1 | Dev (1)", 63.211)]]
        res = plan_videos(vids, Prefs(), scripts=[
            {"name": "Studio Hana Ride.funscript", "duration": 63.211},
            {"name": "Studio Mira Ride.funscript", "duration": 63.211},
            {"name": "Studio Hana Ride Loop.funscript", "duration": 31.064},
            {"name": "Studio Mira Ride Loop.funscript", "duration": 31.064}])
        r = res["roles"]
        for n in ("Hana Full", "Mira Full", "Hana Loop", "Mira Loop"):
            assert r[f"https://tube/v/{n}"] == "chosen", n
        assert r["https://tube/v/Guardsman (Series… Video #1 | Dev (1)"] == "unrelated"

    def test_one_folders_4k_and_1080p_of_a_render_are_one_video(self):
        pack = "https://mega.nz/folder/hu"
        files = [("[Studio] Garden Dream (Full) - Nude.mp4", 651), ("[Studio] Garden Dream (Full) - Clothed.mp4", 652),
                 ("4k-full-nude-garden-dream-studio_1080p.mp4", 249), ("4k-full-clothed-garden-dream-studio_1080p.mp4", 250)]
        vids = []
        for i, (n, sz) in enumerate(files):
            v = _p(f"https://mega.nz/folder/hu/file/{i}", n, pack=pack, size=sz)
            v.duration, v.height = 432.0, 2160 if sz > 600 else 1080
            vids.append(v)
        res = plan_videos(vids, Prefs(), scripts=[{"name": "Studio Garden Dream (Full) - Nude.funscript", "duration": 432.7}])
        chosen = sorted(u for u, r in res["roles"].items() if r in ("chosen", "variant"))
        assert chosen == ["https://mega.nz/folder/hu/file/2", "https://mega.nz/folder/hu/file/3"]

    def test_the_copy_of_the_scripts_exact_length_is_the_pick(self):
        res = plan_videos([
            _v("https://pd/u/a", "Garden Night.mp4", duration=453.37, size=237),
            _v("https://ph/b", "Garden Night", duration=450.0, size=100),
        ], Prefs(), scripts=[{"name": "Garden Night.funscript", "duration": 453.37}])
        assert res["roles"]["https://pd/u/a"] == "chosen"

    def test_script_flavours_of_one_length_are_no_characters(self):
        res = plan_videos([
            _v("https://tube/v/1", "The Visit (Studio) 4K60FPS", duration=170.09),
            _v("https://disk/i/2", "The_Visit_(Studio)_4K60FPS.mp4", duration=170.09),
        ], Prefs(), scripts=[{"name": "SMOOTH The_Visit_(Studio)_4K60FPS.funscript", "duration": 170.095},
                             {"name": "The_Visit_(Studio)_4K60FPS_maxinterval.funscript", "duration": 170.095}])
        assert sorted(res["roles"].values()) == ["alternate", "chosen"]


class TestNamesHostsWrite:
    def test_numbered_files_of_one_folder_are_each_a_video(self):
        pack = "https://mega.nz/folder/loops"
        files = [("Maker Sound Warning-1203344_loop.mp4", 50.0), ("Maker Sound Warning-1209955_loop.mp4", 48.0),
                 ("Maker Sound Warning-1215566_loop.mp4", 48.0), ("Maker-1221177_loop.mp4", 64.0),
                 ("Maker-1226788_loop.mp4", 64.0), ("Maker-1232399_loop.mp4", 67.0)]
        vids = []
        for i, (n, d) in enumerate(files):
            v = _p(f"https://mega.nz/folder/loops/file/{i}", n, pack=pack, size=100 + i)
            v.duration = d
            vids.append(v)
        res = plan_videos(vids, Prefs(), title="[Maker] Short loop collection")
        assert sorted(set(res["roles"].values())) == ["chosen"]

    def test_a_glued_render_name_is_a_variant_not_a_copy(self):
        res = plan_videos([
            _v("https://mega.nz/file/plain", "SongHMV.mp4", size=307, height=1080, duration=157.0),
            _v("https://mega.nz/file/bar", "SongHMVBeatbar.mp4", size=303, height=1080, duration=157.0),
        ], Prefs(), title="[Maker] Song HMV", scripts=[{"name": "Maker Song HMV.funscript", "duration": 157}])
        r = res["roles"]
        assert r["https://mega.nz/file/plain"] == "chosen"
        assert r["https://mega.nz/file/bar"] == "variant"
        assert _group_of(res, "https://mega.nz/file/bar")["tag"] == "Beatbar"

    def test_a_page_titles_subtitle_is_no_variant(self):
        res = plan_videos([
            _v("https://pd/u/a", "[Maker] Garden Lucy.mp4", size=49, height=2160, duration=75.256),
            _v("https://tube/v/1/maker-garden-lucy-beach-day-special/",
               "[Maker] Garden Lucy | Beach Day Special", size=42, height=2160, duration=75.257, source="comment"),
        ], Prefs(), title="[Maker] Garden Lucy", scripts=[{"name": "Maker Garden Lucy.funscript", "duration": 75}])
        assert len([g for g in res["groups"] if g.get("chosen")]) == 1

    def test_a_title_in_one_bracket_meets_its_folder_file(self):
        res = plan_videos([
            _p("https://pd/u/f1", "【maker MMD R18】Wife.mp4", size=94),
            _v("https://iw/v/1/maker-mmd-r18wife", "【maker MMD R18】Wife", height=540, duration=130.0),
        ], Prefs(), scripts=[{"name": "【maker MMD R18】Wife.funscript", "duration": 128.3}])
        assert res["roles"]["https://pd/u/f1"] == "chosen"
        assert res["roles"]["https://iw/v/1/maker-mmd-r18wife"] == "alternate"

class TestSiteIds:
    """A pack of renders to one song, each with its iwara link and a script
    set naming that render's id (synthetic names)."""
    PACK = "https://mega.example/folder/mockpack"

    def _pack_file(self, fid, name, dur):
        v = _p(f"{self.PACK}/file/{fid}", name, pack=self.PACK)
        v.duration = dur
        return v

    def test_a_link_with_a_pack_files_id_is_that_files_copy(self):
        res = plan_videos([
            self._pack_file("f1", "Iwara - Mock Song Dancer A [AAAAaaaa1111] [Source].mp4", 155.0),
            self._pack_file("f2", "Iwara - Mock Song Dancer B [BBBBbbbb2222] [Source].mp4", 156.0),
            _v("https://www.iwara.tv/video/AAAAaaaa1111", "舞者甲", duration=157.0),
            _v("https://www.iwara.tv/video/BBBBbbbb2222", "Mock Song Dancer B", duration=158.0),
        ], Prefs(), scripts=[
            {"name": "Iwara - Mock Song Dancer A [AAAAaaaa1111] [Source].funscript", "duration": 0},
            {"name": "Iwara - Mock Song Dancer B [BBBBbbbb2222] [Source].funscript", "duration": 0},
        ])
        roles = res["roles"]
        assert roles[f"{self.PACK}/file/f1"] == "chosen" and roles[f"{self.PACK}/file/f2"] == "chosen"
        assert _group_of(res, "https://www.iwara.tv/video/AAAAaaaa1111")["chosen"] == f"{self.PACK}/file/f1"
        assert _group_of(res, "https://www.iwara.tv/video/BBBBbbbb2222")["chosen"] == f"{self.PACK}/file/f2"

    def test_links_named_by_different_scripts_are_not_one_video_by_length(self):
        # A pack's render and another dancer's link to the same song, a
        # second apart, each the video of its own script set: two works,
        # not the pack file and a copy of it.
        res = plan_videos([
            self._pack_file("f3", "Iwara - Mock Song Dancer C [CCCCcccc3333] [Source].mp4", 156.0),
            _v("https://www.iwara.tv/video/DDDDdddd4444", "舞者丁", duration=157.0),
        ], Prefs(), scripts=[
            {"name": "Iwara - Mock Song Dancer C [CCCCcccc3333] [Source].funscript", "duration": 0},
            {"name": "Iwara - Dancer D [DDDDdddd4444] [Source].funscript", "duration": 0},
        ])
        assert res["roles"][f"{self.PACK}/file/f3"] == "chosen"
        assert res["roles"]["https://www.iwara.tv/video/DDDDdddd4444"] == "chosen"


class TestScriptsNamingOtherRenders:
    """A reply resyncs the post's script to other renders of one motion and
    names each script after its render's site id."""

    def _scripts(self):
        return [
            {"name": "Mock Riding 3.funscript", "duration": 114.25},
            {"name": "Mock Riding 3.pitch.funscript", "duration": 114.25},
            {"name": "Iwara - Red Dress Riding [EEEEeeee5555] [Source].funscript", "duration": 114.0},
            {"name": "Iwara - Demon Riding [FFFFffff6666] [Source].funscript", "duration": 114.067},
        ]

    def test_each_named_render_is_a_video_of_its_own(self):
        # The renders run 117 s on the host, like the post's own link: by
        # length all four were one video, the two named renders became its
        # fallbacks — never downloaded, their scripts filed on another render.
        res = plan_videos([
            _v("https://mega.nz/file/mockfile#key", "Mock Riding 3.mp4", size=1_000_000_000, duration=114.0),
            _v("https://www.iwara.tv/video/GGGGgggg7777", "Mock Demon Riding", duration=117.0),
            _v("https://www.iwara.tv/video/EEEEeeee5555", "Red Dress Riding", duration=117.0),
            _v("https://www.iwara.tv/video/FFFFffff6666", "Demon Riding", duration=117.0),
        ], Prefs(), title="[Maker] Mock Demon Riding", scripts=self._scripts())
        roles = res["roles"]
        assert roles["https://www.iwara.tv/video/EEEEeeee5555"] == "chosen"
        assert roles["https://www.iwara.tv/video/FFFFffff6666"] == "chosen"
        assert _group_of(res, "https://www.iwara.tv/video/EEEEeeee5555")["alternates"] == []

    def test_reply_links_scripts_name_by_id_are_the_posts(self):
        # Kept apart from the OP's render, a reply's link is still this
        # post's: a script of it carries its id.
        res = plan_videos([
            _v("https://pixeldrain.com/u/mockop01", "Mock Riding 3.mp4", duration=114.0),
            _v("https://www.iwara.tv/video/EEEEeeee5555", "Red Dress Riding", duration=117.0, source="comment"),
            _v("https://www.iwara.tv/video/FFFFffff6666", "Demon Riding", duration=117.0, source="comment"),
        ], Prefs(), title="[Maker] Mock Riding 3", scripts=self._scripts())
        assert res["roles"]["https://www.iwara.tv/video/EEEEeeee5555"] == "chosen"
        assert res["roles"]["https://www.iwara.tv/video/FFFFffff6666"] == "chosen"

    def test_one_named_render_still_takes_its_unnamed_copy(self):
        # Only one video named: an unnamed link of its length is its copy.
        res = plan_videos([
            _v("https://www.iwara.tv/video/EEEEeeee5555", "Red Dress Riding", duration=117.0),
            _v("https://pixeldrain.com/u/mockcopy", "Red Dress Riding.mp4", duration=117.0, size=50_000_000),
        ], Prefs(), title="Red Dress Riding", scripts=[
            {"name": "Iwara - Red Dress Riding [EEEEeeee5555] [Source].funscript", "duration": 117.0}])
        g = _group_of(res, "https://www.iwara.tv/video/EEEEeeee5555")
        assert len(g["members"]) == 2 and g["alternates"]


class TestSameBytes:
    def test_a_reupload_of_the_same_bytes_is_a_mirror_whatever_its_name(self):
        # The OP's MEGA file and a reply's folder re-upload named after the
        # uploader: same byte count, the folder copy's length unread.
        res = plan_videos([
            _v("https://mega.nz/file/x", "Elf.mp4", size=230_870_720, duration=85.0, priority=2.0),
            _p("https://gofile.io/d/f1", "Uploader.mp4", pack="https://gofile.io/d/pack1",
               size=230_870_720),
        ], Prefs(pick_mode="smallest", min_resolution="1080"),
            scripts=[{"name": "Elf.funscript", "duration": 85.5},
                     {"name": "Uploader.funscript", "duration": 85.5}])
        primaries = [g for g in res["groups"] if g["kind"] == "primary"]
        assert len(primaries) == 1
        assert sorted(res["roles"].values()) == ["alternate", "chosen"]

    def test_small_files_of_one_size_stay_apart(self):
        res = plan_videos([
            _v("https://h/a", "One.mp4", size=500_000),
            _v("https://h/b", "Two.mp4", size=500_000),
        ])
        assert res["roles"] == {"https://h/a": "chosen", "https://h/b": "chosen"}

class TestCharacterRenders:
    """A scripter's post links each character's render of one animation:
    one length, names that differ by the character."""

    def _post(self, title):
        return plan_videos([
            _v("https://h/video/1/demo-ivy-garden-run-no-wm-4k/", "[DemoStudio] Ivy - Garden Run: NO WM - 4K 60 FPS.mp4",
               height=2160, size=33_000_000, duration=63.0),
            _v("https://h/video/2/demo-rowan-garden-run-no-wm-4k/", "[DemoStudio] Rowan - Garden Run: NO WM - 4K 60 FPS.mp4",
               height=2160, size=33_800_000, duration=63.0),
            _v("https://h/video/3/marigold-demostudio-4k/", "Marigold [DemoStudio] 4K.mp4",
               height=2160, size=32_800_000, duration=63.0),
        ], Prefs(pick_mode="smallest", min_resolution="1080"), credits=["DemoStudio"], title=title,
            scripts=[{"name": "Ivy Reverse Cowgirl Animation (4K).funscript", "duration": 63.0}])

    def test_the_render_named_by_the_title_is_the_posts_video(self):
        res = self._post('[DemoStudio] Ivy "Garden Run"')
        assert res["roles"]["https://h/video/1/demo-ivy-garden-run-no-wm-4k/"] == "chosen"
        # the smallest file, an unrelated name of that length, is no pick
        assert res["roles"]["https://h/video/3/marigold-demostudio-4k/"] != "chosen"
        assert res["roles"]["https://h/video/2/demo-rowan-garden-run-no-wm-4k/"] == "variant"

    def test_a_title_no_link_carries_whole_leaves_the_size_rule(self):
        res = self._post("[DemoStudio] Garden Collection")
        assert res["roles"]["https://h/video/3/marigold-demostudio-4k/"] == "chosen"


class TestClipsNamedByPostNumber:
    """A collection of short booru clips, each script named by its clip's
    post number ("1000101.funscript" beside "rule34.xyz/post/1000101")."""

    def test_clips_of_one_length_are_not_copies_of_each_other(self):
        # Under a minute and of near-equal lengths, the clips were folded
        # together by the scripts' lengths: most became "fallbacks" of
        # others and were never downloaded.
        ids = [1000101, 1000202, 1000303, 1000404, 1000505]
        res = plan_videos(
            [_v(f"https://rule34.xyz/post/{n}", f"mock tags, heroine - Rule 34 XYZ ({i})", duration=8.0 + i * 0.1)
             for i, n in enumerate(ids)],
            Prefs(), title="Mock Clips Collection - 5 scripts",
            scripts=[{"name": f"{n}.funscript", "duration": 8.0} for n in ids])
        assert set(res["roles"].values()) == {"chosen"}
        assert all(g["alternates"] == [] for g in res["groups"])

    def test_a_number_inside_a_longer_one_names_nothing(self):
        from funpairdl.core.video_plan import names_id
        assert names_id("(Husk) 1000404.funscript", "1000404")
        assert not names_id("11000404.funscript", "1000404")
        assert not names_id("1000404.funscript", "100040")


class TestScriptersArchiveBesideTheWorksLink:
    def test_the_archives_other_works_are_not_the_posts(self):
        # The post links its work's video and the scripter's whole folder,
        # which holds other works with their scripts. The post's script has
        # its video outside the folder: the folder's "Mock Heroine" files are
        # not this post's (they were taken for its video, and the post's
        # scripts merged into the library work holding them).
        folder = "https://mega.nz/folder/mockfold#key"
        own = _v("https://mega.nz/file/mockfile#key", "モック編.mp4", duration=738.0, size=1_400_000_000)
        pack = []
        for i, (name, dur) in enumerate([("Mock Heroine - Series.mp4", 50.0),
                                         ("Mock Heroine - Series-longer.mp4", 500.0),
                                         ("Another Work.mp4", 120.0)]):
            v = _p(f"{folder}/file/f{i}", name, pack=folder)
            v.duration = dur
            pack.append(v)
        res = plan_videos([own, *pack], Prefs(), title="【Free】【S001】【Multi-axis】モック編", scripts=[
            {"name": "モック編.funscript", "duration": 738.0},
            {"name": "モック編.roll.funscript", "duration": 738.0},
            {"name": "Mock Heroine - Series.funscript", "duration": 50.0, "pack": True},
            {"name": "Mock Heroine - Series-longer.funscript", "duration": 500.0, "pack": True},
        ])
        assert res["roles"][own.url] == "chosen"
        assert all(res["roles"][v.url] == "unrelated" for v in pack)

    def test_one_shared_word_is_a_sibling_work_not_the_posts(self):
        # The post's script ("Full Twin Paizuri") has its video on a tube
        # site; the scripter's backup list holds a copy of it and an earlier
        # work, "Gyaru Palm Paizuri", already in the library. One shared word made
        # that file the post's video: the post was merged into it and its
        # own long video never fetched.
        lst = "https://pixeldrain.com/l/mocklist"
        tube = _v("https://tube.example/video/1/full-twin-paizuri/", "[Full] Twin Paizuri.mp4",
                  duration=2747.0, size=1_300_000_000, height=1080)
        sibling = _p("https://pixeldrain.com/u/mocksib", "Gyaru Palm Paizuri.mp4", pack=lst)
        copy = _p("https://pixeldrain.com/u/mockcopy", "[Full] Twin Paizuri.mp4", pack=lst)
        res = plan_videos([sibling, copy, tube], Prefs(), title="Twin Paizuri by MockArtist", scripts=[
            {"name": "Full Twin Paizuri.funscript", "duration": 2746.7},
            {"name": "[Smooth] Gyaru Palm Paizuri.funscript", "duration": 0, "pack": True},
            {"name": "[Full] Twin Paizuri.funscript", "duration": 0, "pack": True},
        ])
        assert res["roles"][sibling.url] == "unrelated"
        assert res["roles"][tube.url] == "chosen"
        assert res["roles"][copy.url] == "alternate"

    def test_a_length_a_second_off_is_chance_beside_an_archive(self):
        # The post's own scripts sit in a scripts-only folder (so not
        # "pack"); its video is a separate link. The archive's
        # "animationextend.mp4" runs 243 s by the post's 244 s video —
        # no shared word, so not a render of it.
        folder = "https://mega.nz/folder/mockarch#key"
        own = _v("https://mega.nz/file/mockown#key", "ClipSaver_abc123_(1282p).mp4", duration=244.0, size=46_000_000)
        pack = []
        for i, (name, dur, size) in enumerate([("Heroine - Series.mp4", 50.0, 29_000_000),
                                               ("animation.mp4", 119.0, 128_000_000),
                                               ("animationextend.mp4", 243.0, 326_000_000),
                                               ("Another Work.mp4", 120.0, 60_000_000)]):
            v = _p(f"{folder}/file/f{i}", name, pack=folder)
            v.duration, v.size = dur, size
            pack.append(v)
        res = plan_videos([own, *pack], Prefs(), title="【Free】【S002】【Multi-axis】", scripts=[
            {"name": "ClipSaver_abc123_(1282p).funscript", "duration": 0},
            {"name": "ClipSaver_abc123_(1282p).pitch.funscript", "duration": 0},
            {"name": "Heroine - Series.funscript", "duration": 0, "pack": True},
        ])
        assert res["roles"][own.url] == "chosen"
        assert {res["roles"][v.url] for v in pack} == {"unrelated"}

    def test_a_folder_file_with_a_script_of_its_name_is_the_posts(self):
        # The post's only link is a list of two works, each a video with a
        # script of its name; one is named by a bare number. With no words
        # in "2", it was taken for another work and its script given to
        # the other video.
        lst = "https://pixeldrain.com/l/mocklst2"
        two = _p("https://pixeldrain.com/u/mocktwo", "2.mp4", pack=lst)
        remote = _p("https://pixeldrain.com/u/mockrc", "Remote Control.mp4", pack=lst)
        res = plan_videos([two, remote], Prefs(), title="[Request] Mock Heroine PMV + Mock 4K HMV | MockArtist",
                          scripts=[{"name": "2.funscript", "duration": 0, "pack": True},
                                   {"name": "Remote Control.funscript", "duration": 0, "pack": True}])
        assert res["roles"][two.url] == "chosen"
        assert res["roles"][remote.url] == "chosen"


class TestBooruHostInNames:
    def test_a_host_name_shared_is_no_shared_work(self):
        # A request filler's folder holds several fills; the post's own
        # booru link is probed as "r-34.xyz <id>" and another fill is named
        # "<tags> - R-34.XYZ.mp4". Sharing "r xyz" made the post's link a
        # copy of that file, and it was downloaded with that file's script.
        folder = "https://pixeldrain.com/d/mockfill"
        post_vid = _p(f"{folder}/Mock Heroine wants a treat.mp4", "Mock Heroine wants a treat.mp4", pack=folder)
        other = _p(f"{folder}/2d mockartist emoji race - R-34.XYZ.mp4", "2d mockartist emoji race - R-34.XYZ.mp4",
                   pack=folder)
        booru = _v("https://r-34.xyz/post/7000001?&d=mock", "r-34.xyz 7000001.mp4", duration=59.0)
        res = plan_videos([post_vid, other, booru], Prefs(), title="Mock Heroine wants a treat (Request Fill)",
                          scripts=[{"name": "Mock Heroine wants a treat.funscript", "duration": 59.0},
                                   {"name": "2d mockartist emoji race - R-34.XYZ.funscript", "duration": 0, "pack": True},
                                   {"name": "Mock Heroine wants a treat.funscript", "duration": 0, "pack": True}])
        assert res["roles"][other.url] == "unrelated"
        assert res["roles"][booru.url] != "unrelated"

    def test_a_length_alone_brings_no_archive_file_in(self):
        # The post's own video (181 s) and scripts named only by a release
        # code; the scripter's archive holds a byte copy of the video and
        # other works of 178 s and 180 s. Those two were chosen by length,
        # and the 178 s one, a library work, swallowed the post.
        folder = "https://mega.nz/folder/mockarc3#key"
        own = _v("https://mega.nz/file/mockown3#key", "ClipSaver_xyz789_(1920p).mp4",
                 duration=181.0, size=105_000_000)
        copy = _p(f"{folder}/file/c0", "ClipSaver_xyz789_(1920p).mp4", pack=folder)
        copy.duration, copy.size = 181.0, 105_000_000
        others = []
        for i, (name, dur, size) in enumerate([("remote_control.mp4", 178.0, 270_000_000),
                                               ("Another Dance v2.mp4", 180.0, 250_000_000),
                                               ("Heroine - Series.mp4", 50.0, 29_000_000)]):
            v = _p(f"{folder}/file/o{i}", name, pack=folder)
            v.duration, v.size = dur, size
            others.append(v)
        res = plan_videos([own, copy, *others], Prefs(), title="【Free】【S003】【Multi-axis】 mock mama", scripts=[
            {"name": "S003.funscript", "duration": 181.3},
            {"name": "S003.pitch.funscript", "duration": 181.3},
            {"name": "Heroine - Series.funscript", "duration": 0, "pack": True},
        ])
        assert res["roles"][own.url] == "chosen"
        assert res["roles"][copy.url] == "alternate"
        assert {res["roles"][v.url] for v in others} == {"unrelated"}

    def test_a_folder_of_scripted_clips_is_the_posts_collection(self):
        # A collection post: the folder holds each clip with a script of its
        # name; a reply links a compilation of them all with its own script.
        # The compilation read as "the post's video found outside the folder"
        # and the folder's clips as another scripter's archive.
        folder = "https://mega.nz/folder/mockcoll#key"
        comp = _v("https://mega.nz/file/mockcomp#key", "[MockArtist] Animation collection Scripted By Fan.mp4",
                  duration=1278.0, size=500_000_000)
        clips = []
        for i, (name, dur) in enumerate([("Fox_Doggy_Loop_HD.mp4", 12.6), ("Fox Part 3_HD.mp4", 82.7),
                                         ("Cat_Full_HD.mp4", 90.0), ("Shark_Missionary_POV.mp4", 38.0)]):
            v = _p(f"{folder}/file/c{i}", name, pack=folder)
            v.duration = dur
            clips.append(v)
        res = plan_videos([comp, *clips], Prefs(), title="[MockArtist] Animation collection, 4 free scripts",
                          scripts=[{"name": "MockArtist Animation collection Scripted By Fan.funscript", "duration": 1278.0},
                                   *[{"name": v.name.rsplit(".", 1)[0] + ".funscript", "duration": 0, "pack": True} for v in clips]])
        assert res["roles"][comp.url] == "chosen"
        assert {res["roles"][v.url] for v in clips} == {"chosen"}
