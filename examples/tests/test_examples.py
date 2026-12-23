"""Tests for the examples. Run: python3 -m unittest discover -s examples/tests

Uses a fixture chat.db built in a temp dir, with the payload of a real card
update row (synthetic PoC card), so no live Messages data is touched.
"""
import base64
import contextlib
import glob
import io
import json
import os
import plistlib
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
BALLOON = "com.apple.messages.MSMessageExtensionBalloonPlugin:ABCDE12345:com.quietnebula.clawcards.messages"
os.environ["CLAWCARDS_BALLOON"] = BALLOON

import cardlib  # noqa: E402
import card_loop  # noqa: E402
import send_card  # noqa: E402


def fixture_db(path, rows):
    con = sqlite3.connect(path)
    con.executescript("""
        CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, is_from_me INT,
          associated_message_guid TEXT, associated_message_type INT, payload_data BLOB,
          balloon_bundle_id TEXT, handle_id INT, date INT);
        CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
        CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT);
        CREATE TABLE chat_message_join (chat_id INT, message_id INT);
        INSERT INTO handle VALUES (1, '+15550000001'), (2, '+15550000002');
        INSERT INTO chat VALUES (1, 'any;-;+15550000001'), (2, 'iMessage;+;chat123');
    """)
    for r in rows:
        date = r[9] if len(r) > 9 else 0
        con.execute("INSERT INTO message VALUES (?,?,?,?,?,?,?,?,?)", (*r[:8], date))
        con.execute("INSERT INTO chat_message_join VALUES (?,?)", (r[8], r[0]))
    con.commit()
    con.close()


class ExampleTests(unittest.TestCase):
    def setUp(self):
        fx = cardlib.load_json(os.path.join(HERE, "fixtures", "update-row.json"))
        self.update_payload = base64.b64decode(fx["payload_b64"])

    def test_example_cards_fit_and_round_trip(self):
        for path in glob.glob(os.path.join(os.path.dirname(HERE), "cards", "*.json")):
            card = cardlib.load_json(path)
            self.assertEqual(cardlib.decode_card_url(cardlib.card_url(card)), card, path)

    def test_golden_cards_still_decode(self):
        # Frozen wire URLs (README "Versioning"): never edit them; a breaking
        # change adds a migration and a new golden/v<N> folder instead.
        golden = sorted(glob.glob(os.path.join(HERE, "fixtures", "golden", "v*", "*.url")))
        self.assertGreaterEqual(len(golden), 30)
        for path in golden:
            v = int(os.path.basename(os.path.dirname(path))[1:])
            with open(path) as f:
                card = cardlib.decode_card_url(f.read().strip())
            self.assertEqual(card["v"], v, path)
            self.assertTrue(card["summary"] and card["body"], path)
            self.assertEqual("result" in card, path.endswith(".answered.url"), path)

    def test_oversized_card_is_refused(self):
        # v1 cards are never compressed, so 6 KB of text breaks the 7 KB URL cap.
        v1 = {"v": 2, "id": "x", "summary": "s", "minRenderer": 1, "actions": [],
              "body": [{"type": "text", "text": "x" * 6000}]}
        with self.assertRaises(ValueError):
            cardlib.card_url(v1)
        # Any card over the 24 KB JSON cap is refused before compression.
        huge = dict(v1, minRenderer=2, body=[{"type": "text", "text": "x" * 30000}])
        with self.assertRaises(ValueError):
            cardlib.card_url(huge)

    def test_every_example_and_golden_card_matches_its_schema(self):
        cards = [cardlib.load_json(p) for p in glob.glob(os.path.join(os.path.dirname(HERE), "cards", "*.json"))]
        for path in glob.glob(os.path.join(HERE, "fixtures", "golden", "v*", "*.url")):
            with open(path) as f:
                cards.append(cardlib.decode_card_url(f.read().strip()))
        self.assertGreaterEqual(len(cards), 45)
        for card in cards:
            self.assertEqual(cardlib.schema_errors(card, cardlib.load_schema(card["v"])), [], card["id"])

    def test_typos_are_refused_before_sending(self):
        # The app would draw these with holes (README "Versioning"); the
        # sender refuses them, naming where the problem is.
        base = cardlib.load_json(os.path.join(os.path.dirname(HERE), "cards", "travel-import.json"))

        def refused(change, *fragments):
            card = json.loads(json.dumps(base))
            change(card)
            with self.assertRaises(ValueError) as cm:
                cardlib.card_url(card)
            for fragment in fragments:
                self.assertIn(fragment, str(cm.exception))

        refused(lambda c: c["body"][0]["badge"].update(tone="wran"),
                'card.body[0](header).badge.tone: "wran" is not one of neutral')
        refused(lambda c: c["body"].append({"type": "row", "subtitle": "no title"}),
                "(row): missing required field 'title'")
        refused(lambda c: c["body"].append({"type": "rwo", "title": "t"}), '"rwo" is not one of vstack')
        refused(lambda c: c["body"].append({"type": "row", "title": "t", "subtitel": "s"}),
                "(row): unknown field 'subtitel'")
        refused(lambda c: c["body"].append({"type": "progress", "value": 60}), "60 is above the maximum 1")
        refused(lambda c: c["actions"][0].update(kind="snooze"), "card.actions[0].kind")
        refused(lambda c: c.update(tint="blue"), "card.tint")
        refused(lambda c: c.pop("summary"), "missing required field 'summary'")
        refused(lambda c: c.update(v=99), "no schema for card v99")
        cardlib.card_url(base)  # and the untouched card still packs

    def test_options_an_answer_cannot_tell_apart_are_refused(self):
        def errors(*body):
            return cardlib.rule_errors({"v": 2, "id": "x", "summary": "s", "minRenderer": 2, "actions": [], "body": list(body)})
        chips = lambda *options: {"type": "chips", "name": "when", "options": list(options), "multi": True}
        items = lambda *ids: {"type": "checklist", "name": "todo", "items": [{"id": i, "label": "Milk, eggs"} for i in ids]}
        self.assertEqual(errors(chips("Fri 7 PM", "Sat 8 PM"), items("a", "b")), [])
        self.assertIn('option "Fri, 7 PM" has a comma', errors(chips("Fri, 7 PM", "Sat"))[0])
        self.assertEqual(errors(chips("A", "B", "A")), ['card.body: chips "when": option "A" is there more than once'])
        self.assertEqual(errors(chips("", "A")), ['card.body: chips "when" has an empty option'])
        self.assertIn('item id "a,b" has a comma', errors(items("a,b", "c"))[0])
        self.assertIn('item id "a" is there more than once', errors({"type": "section", "children": [items("a", "a")]})[0])

    def test_validator_rejects_keywords_it_does_not_implement(self):
        with self.assertRaises(ValueError):
            cardlib.schema_errors({}, {"oneOf": []})

    def test_results_from_real_update_payload(self):
        with tempfile.TemporaryDirectory() as d:
            db = os.path.join(d, "chat.db")
            fixture_db(db, [
                # the original card, after an update: type 3 pointing at itself
                (9, "ORIG-GUID", 1, "ORIG-GUID", 3, self.update_payload, BALLOON, None, 1),
                # owner tap, later superseded by our own update: relabelled type 3
                (10, "TAP-1", 0, "ORIG-GUID", 3, self.update_payload, BALLOON, 1, 1),
                # our own in-place update: skipped
                (11, "UPD-1", 1, "ORIG-GUID", 2, self.update_payload, BALLOON, None, 1),
                # a card sent to us by the phone (original): points at itself
                (12, "PHONE-CARD", 0, "PHONE-CARD", 3, self.update_payload, BALLOON, 1, 1),
                # someone else's tap in a group, still the latest: type 2
                (13, "TAP-2", 0, "p:0/ORIG-GUID", 2, self.update_payload, BALLOON, 2, 2),
                # another app's balloon: ignored
                (14, "OTHER", 0, "ORIG-GUID", 2, self.update_payload,
                 BALLOON.replace("clawcards", "other"), 1, 1),
            ])
            results = list(cardlib.results_since(0, db=db))
        self.assertEqual([r["rowid"] for r in results], [10, 13], "superseded tap still counts")
        owner = results[0]
        self.assertEqual(owner["action_id"], "approve")
        self.assertEqual(owner["renderer"], 1)
        self.assertEqual(owner["answers_guid"], "ORIG-GUID")
        self.assertEqual(results[1]["answers_guid"], "ORIG-GUID", "p:0/ prefix stripped")

    def test_a_malformed_message_does_not_stop_the_watcher(self):
        def payload(url):
            objects = ["$null", {"NS.keys": [plistlib.UID(2)], "NS.objects": [plistlib.UID(3)]}, "URL", url]
            return plistlib.dumps({"$objects": objects, "$top": {"root": plistlib.UID(1)}}, fmt=plistlib.FMT_BINARY)
        plain = lambda value: payload(cardlib.PLAIN + base64.b64encode(json.dumps(value).encode()).decode())
        bad = [b"", b"not a plist", plistlib.dumps({"$objects": []}), plistlib.dumps([1]), payload("data:,!!!"), payload("data:,e30"),
               payload(cardlib.DEFLATE + "AAAA"), payload("x" * (cardlib.MAX_DECODE_URL + 1)), plain([1]), plain("card"), plain({"id": "x"}),
               plain({"result": "yes"}), plain({"result": [1]}), plain({"result": {"actionId": 7}}), None]
        rows = [(i, f"BAD-{i}", 0, "ORIG", 2, p, BALLOON, 1, 1) for i, p in enumerate(bad, 1)]
        good = plain({"id": "x", "result": {"actionId": "approve", "renderer": 2, "at": 1}})
        # 2026-12-01T00:00:00Z, in Messages' nanoseconds since 2001
        rows.append((99, "TAP", 0, "ORIG", 2, good, BALLOON, 1, 1, (1796083200 - 978307200) * 10**9))
        rows.append((100, "UNDATED", 0, "ORIG", 2, good, BALLOON, 1, 1, None))
        with tempfile.TemporaryDirectory() as d:
            db = os.path.join(d, "chat.db")
            fixture_db(db, rows)
            results = list(cardlib.results_since(0, db=db))
        self.assertEqual([(r["rowid"], r["action_id"], r["sent_at"]) for r in results], [(99, "approve", 1796083200), (100, "approve", 978307200)])

    def run_loop(self, card, *results):
        """What card_loop sends and prints, given what comes back."""
        sent, out = [], io.StringIO()
        def send(chat, c, replace_card_id=None):
            cardlib.card_url(c)
            sent.append((c, replace_card_id))
            return {"messageGuid": "ORIG"}
        base = {"answers_guid": "ORIG", "sender": "+15550000001", "chat": "any;-;+15550000001", "values": None}
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "card.json")
            with open(path, "w") as f:
                json.dump(card, f)
            with mock.patch.object(cardlib, "send_card", send), mock.patch.object(card_loop, "latest_rowid", lambda: 0), \
                 mock.patch.object(cardlib, "results_since", lambda after: iter([{**base, "rowid": i, **r} for i, r in enumerate(results, 1)])), \
                 mock.patch.object(sys, "argv", ["card_loop.py", "--chat", "iMessage;-;+15550000001", "--card", path]), \
                 mock.patch.dict(os.environ, {"OWNER_HANDLES": "+15550000001"}), contextlib.redirect_stdout(out):
                card_loop.main()
        return sent, out.getvalue()

    def test_loop_does_not_act_on_an_answer_sent_after_exp(self):
        card = cardlib.load_json(os.path.join(os.path.dirname(HERE), "cards", "travel-import.json"))
        card["exp"] = 1796083200
        for sent_at, accepted, label in ((1796083200, True, "Approved"), (1796083201, False, "Expired")):
            sent, out = self.run_loop(card, {"action_id": "approve", "sent_at": sent_at})
            self.assertIn(json.dumps({"accepted": accepted})[1:-1], out)
            closed, replaced = sent[-1]
            self.assertEqual((replaced, closed["body"][0]["badge"]["label"]), (card["id"], label))
            self.assertEqual(closed["summary"], card["summary"], "docs/cards.md: an update keeps the summary")

    def test_outcome_card_can_be_sent_whatever_the_card_placed_its_actions_in(self):
        for path in glob.glob(os.path.join(os.path.dirname(HERE), "cards", "*.json")):
            card = cardlib.load_json(path)
            card["body"].append({"type": "section", "children": [
                {"type": "row", "title": "t", "action": card["actions"][0]["id"]}, {"type": "button", "action": card["actions"][0]["id"]},
                {"type": "tabs", "tabs": [{"title": "T", "children": [{"type": "button", "action": card["actions"][0]["id"]}]}]}]})
            with self.subTest(card=os.path.basename(path)):
                cardlib.validate_card(card)
                cardlib.validate_card(card_loop.outcome_card(card, "Done", "good"))

    def test_same_dm(self):
        self.assertTrue(card_loop.same_dm("any;-;+15550000001", "iMessage;-;+15550000001"))
        self.assertFalse(card_loop.same_dm("any;-;+15550000002", "iMessage;-;+15550000001"))
        self.assertFalse(card_loop.same_dm("iMessage;+;chat123", "iMessage;+;chat123"))

    def test_outcome_card_removes_actions_and_sets_badge(self):
        card = cardlib.load_json(os.path.join(os.path.dirname(HERE), "cards", "travel-import.json"))
        done = card_loop.outcome_card(card, "Approved", "good")
        self.assertEqual(done["actions"], [])
        self.assertNotIn("expanded", done)
        self.assertEqual(done["body"][0]["badge"], {"label": "Approved", "tone": "good"})
        self.assertEqual(card["actions"][0]["id"], "approve", "original untouched")

    def test_refused_card_sends_nothing(self):
        # A card that fails validation must not reach imsg at all.
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "bad.json")
            card = cardlib.load_json(os.path.join(os.path.dirname(HERE), "cards", "package.json"))
            card["v"] = 99
            with open(path, "w") as f:
                json.dump(card, f)
            calls = []
            real_run, real_argv = cardlib.subprocess.run, sys.argv
            cardlib.subprocess.run = lambda cmd, **kw: calls.append(cmd)
            sys.argv = ["send_card.py", "--chat", "iMessage;-;+15550000001", path]
            try:
                with self.assertRaises(ValueError):
                    send_card.main()
            finally:
                cardlib.subprocess.run, sys.argv = real_run, real_argv
            self.assertEqual(calls, [])

    def test_send_card_has_no_companion_option(self):
        # Separate texts showed beside every working card on the iPhone
        # (kb/device-testing.md); the card's summary is its only fallback.
        sys_argv = sys.argv
        sys.argv = ["send_card.py", "--chat", "x", "--companion", "card.json"]
        try:
            with self.assertRaises(SystemExit):
                send_card.main()
        finally:
            sys.argv = sys_argv

    def test_large_v2_cards_compress_and_match_the_swift_fixture(self):
        cards = os.path.join(os.path.dirname(HERE), "cards")
        trip = cardlib.load_json(os.path.join(cards, "trip-artifact.json"))
        url = cardlib.card_url(trip)
        self.assertTrue(url.startswith(cardlib.DEFLATE))
        self.assertEqual(cardlib.decode_card_url(url), trip)
        with open(os.path.join(HERE, "fixtures", "trip-artifact.url")) as f:
            self.assertEqual(f.read().strip(), url, "regenerate the fixture: Swift decodes this exact URL")
        small = cardlib.load_json(os.path.join(cards, "dinner-pick.json"))
        self.assertTrue(cardlib.card_url(small).startswith(cardlib.PLAIN))

    def test_dry_run_builds_replace_command(self):
        with tempfile.TemporaryDirectory() as d:
            cardlib.STATE = __import__("pathlib").Path(d) / "state.json"
            cardlib.save_state({"print-job": {"guid": "G1", "session": "S1", "chat": "c"}})
            card = cardlib.load_json(os.path.join(os.path.dirname(HERE), "cards", "print-job-step3.json"))
            out = cardlib.send_card("iMessage;-;+15550000001", card, "print-job", dry_run=True)
        cmd = out["cmd"]
        self.assertIn("send-balloon", cmd)
        self.assertEqual(cmd[cmd.index("--session") + 1], "S1")
        self.assertEqual(cmd[cmd.index("--replace") + 1], "G1")
        self.assertEqual(cmd[cmd.index("--balloon-id") + 1], BALLOON)


FIT_REPORT = {
    "id": "t", "renderer": 2, "maxHeight": 300, "fits": False, "snapshots": [],
    "notes": ["Taller than the bubble at 268.67 pt (394 of 300 pt): ..."],
    "widths": [
        {"width": 370.5, "height": 338, "fits": False, "answered": {"ok": 330},
         "parts": [{"node": "top strip", "height": 38}]},
        {"width": 268.67, "height": 394, "fits": False, "answered": {"ok": 386}, "parts": [
            {"node": "top strip", "height": 38}, {"node": "body[1] checklist", "height": 140}]},
    ],
}


class LayoutCheckTests(unittest.TestCase):
    """send_card's use of the layout check, with the simulator stubbed out."""

    def card(self):
        return cardlib.load_json(os.path.join(os.path.dirname(HERE), "cards", "home-check.json"))

    def test_describe_fit_shows_the_narrowest_width(self):
        text = cardlib.describe_fit(FIT_REPORT)
        self.assertIn("268.67 pt wide: 394 of 300 pt, TOO TALL", text)
        self.assertIn("Parts at 268.67 pt:", text)
        self.assertIn("140 pt  body[1] checklist", text)
        self.assertIn("Answered with ok: 386 pt", text)
        self.assertIn("Note: Taller than the bubble", text)

    def test_describe_fit_says_how_larger_text_fares(self):
        self.assertNotIn("larger text", cardlib.describe_fit(FIT_REPORT))
        report = {**FIT_REPORT, "largerText": {"width": 268.67, "height": 312, "fits": False, "clipped": []}}
        self.assertIn("With larger text: 312 of 300 pt, TOO TALL", cardlib.describe_fit(report))

    def test_overflowing_card_is_refused_unless_allowed(self):
        fit = lambda card: FIT_REPORT  # noqa: E731
        with self.assertRaises(SystemExit) as e:
            send_card.check_layout(self.card(), fit=fit)
        self.assertIn("--allow-overflow", str(e.exception.code))
        self.assertIn("overflows (allowed)", send_card.check_layout(self.card(), True, fit=fit))

    def test_missing_simulator_skips_the_check(self):
        def fit(card):
            raise cardlib.FitUnavailable("no booted simulator has ClawCards installed")
        self.assertIn("layout not checked", send_card.check_layout(self.card(), fit=fit))

    def fake_app(self, report):
        """Stubs the simulator: launching the app writes `report`."""
        import subprocess
        from unittest import mock

        def simctl(*args, **kw):
            if args[0] == "launch":
                out = args[args.index("-fitOut") + 1]
                with open(os.path.join(out, "report.json"), "w") as f:
                    json.dump(report, f)
            return subprocess.CompletedProcess(args, 0, "", "")
        return mock.patch.multiple(cardlib, _simctl=simctl, fit_simulator=lambda: "SIM")

    def test_missing_pngs_fail_loudly(self):
        broken = dict(FIT_REPORT, snapshotError="the snapshot came out as one flat color")
        with tempfile.TemporaryDirectory() as d, self.fake_app(broken):
            with self.assertRaisesRegex(cardlib.FitUnavailable, "could not draw the PNGs: .*flat color"):
                cardlib.fit_check(self.card(), png_dir=d)
            with self.assertRaisesRegex(cardlib.FitUnavailable, "wrote none"):
                with self.fake_app(dict(FIT_REPORT)):
                    cardlib.fit_check(self.card(), png_dir=d)
            # Without --png the PNGs aren't needed.
            self.assertFalse(cardlib.fit_check(self.card())["fits"])

    def test_check_fit_fails_a_card_that_cuts_off_text(self):
        import check_fit
        from unittest import mock
        fits = dict(FIT_REPORT, fits=True, clipped=[])
        clipped = dict(fits, clipped=[{"role": "action `add` label", "text": "Add to trip",
                                       "widths": [268.67], "lineLimit": 1}])
        path = os.path.join(os.path.dirname(HERE), "cards", "home-check.json")
        for report, code in [(fits, 0), (clipped, 1)]:
            with mock.patch.object(cardlib, "fit_check", lambda card, png_dir=None, r=report: dict(r)), \
                    mock.patch.object(sys, "argv", ["check_fit.py", path]), \
                    mock.patch("sys.stdout", new_callable=__import__("io").StringIO), \
                    self.assertRaises(SystemExit) as e:
                check_fit.main()
            self.assertEqual(e.exception.code, code)

    def test_a_card_whose_answer_would_not_fit_is_refused(self):
        def card(n, actions, body=()):
            return {"v": 2, "minRenderer": 1, "id": "big", "summary": "s",
                    "body": [{"type": "text", "text": "x" * n}, *body], "actions": actions}
        ok = [{"id": "ok", "label": "OK", "kind": "confirm"}]
        field = [{"type": "field", "name": "note", "label": "Note"}]
        cardlib.card_url(card(3000, ok))
        with self.assertRaisesRegex(ValueError, r"an answer to this card could be \d+ bytes; a phone can send back 5000"):
            cardlib.card_url(card(4000, ok))
        cardlib.card_url(card(4000, []))  # nothing to answer
        with self.assertRaisesRegex(ValueError, "an answer to this card"):
            cardlib.card_url(card(3000, ok, field))  # room for what they type
        self.assertIsNone(cardlib.largest_answer(card(10, [])))

    def test_fit_check_validates_before_launching(self):
        card = self.card()
        card["body"][0]["type"] = "headr"
        with self.assertRaises(ValueError):
            cardlib.fit_check(card)


if __name__ == "__main__":
    unittest.main()
