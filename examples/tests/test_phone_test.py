"""Tests for phone-test/phone_test.py: whole runs, with no phone and no Messages.

A stand-in `imsg` records what it's asked to send, a fixture chat.db holds the
answers, and the clock is ours. Every name, number and id is made up.
"""
import contextlib
import copy
import io
import json
import os
import plistlib
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path[:0] = [str(HERE), str(ROOT / "phone-test"), str(ROOT / "examples")]

import cardlib  # noqa: E402
import phone_test as pt  # noqa: E402
from test_examples import fixture_db  # noqa: E402

GATEWAY_RUNNING = pt.gateway_running   # each test has a stand-in for it
TEAM = "ABCDE12345"
SAM, OTHER = "+15550000001", "+15550000002"   # fixture_db's two people
BALLOON = pt.BALLOON.format(TEAM)

IMSG = r'''#!PYTHON
import json, pathlib, sys, time
here = pathlib.Path(__file__).parent
mode = json.loads((here / "mode.json").read_text())
args = sys.argv[1:]
if args[:1] == ["status"]:
    print("a log line"); print(json.dumps(mode["status"])); sys.exit(0)
get = lambda flag: args[args.index(flag) + 1] if flag in args else None
log = here / "sent.jsonl"
n = len(log.read_text().splitlines()) + 1 if log.exists() else 1
with log.open("a") as f:
    f.write(json.dumps({"chat": get("--chat"), "url": pathlib.Path(get("--url-file")).read_text(), "replace": get("--replace"),
                        "balloon": get("--balloon-id"), "guid": f"GUID-{n}"}) + "\n")
how = mode.get("send", "ok")
if how == "refuse":
    print(f"(not_started) no chat for {get('--chat')} in 0A1B2C3D-0000-4000-8000-00000000000{n}", file=sys.stderr); sys.exit(1)
if how == "lost reply":
    print(json.dumps({"success": False, "error": "bridge send-balloon (may_have_completed): no reply"})); sys.exit(1)
if how == "long refusal":
    print("(not_started) " + get("--chat") + "x" * 395, file=sys.stderr); sys.exit(1)
if how == "hang": time.sleep(30)
if how == "garbage": print("done!"); sys.exit(0)
print(json.dumps({"sessionIdentifier": "S-1"} if how == "no id" else {"messageGuid": f"GUID-{n}", "sessionIdentifier": f"S-{n}"}))
'''


class Clock:
    """The script's `time`, moved on by its own sleeping."""
    strftime, localtime = staticmethod(time.strftime), staticmethod(time.localtime)

    def __init__(self):
        self.now = 1796083200.0

    def time(self):
        return self.now
    monotonic = time

    def sleep(self, seconds):
        self.now += seconds


class PhoneTestCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        self.db = self.dir / "chat.db"
        fixture_db(self.db, [])
        self.imsg = self.dir / "imsg"
        self.imsg.write_text(IMSG.replace("PYTHON", sys.executable))
        self.imsg.chmod(0o755)
        self.mode(status={"version": "0.22.1", "v2_ready": True, "selectors": {"extensionBalloonMessage": True}})
        self.clock, self.gateway, self.out = Clock(), False, ""
        self.data = self.dir / "data"
        for target, name, value in ((pt, "DATA", self.data), (pt, "time", self.clock), (pt, "gateway_running", lambda: self.gateway),
                                    (sys, "platform", "darwin"), (cardlib, "STATE", cardlib.STATE)):
            patch = mock.patch.object(target, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        env = mock.patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ["OPENCLAW_CONFIG_PATH"] = str(self.dir / "no-openclaw.json")
        self.settings()

    def tearDown(self):
        # Whatever a test did, nothing private was printed or reported.
        reports = "".join(p.read_text() for p in self.data.glob("reports/*.md"))
        for private in (SAM, OTHER, TEAM, "GUID-", "S-1", "0A1B2C3D"):
            self.assertNotIn(private, self.out + reports)
        self.assertNotIn("robin", reports, "a report can be handed on as it is")

    # --- the Mac

    def settings(self, **change):
        pt.write_private(self.data / "settings.json", json.dumps(
            {"teamId": TEAM, "phones": {"robin": "+1 (555) 000-0001"}, "imsg": str(self.imsg), "chatDb": str(self.db), **change}))

    def mode(self, **change):
        path = self.dir / "mode.json"
        path.write_text(json.dumps({**(json.loads(path.read_text()) if path.exists() else {}), **change}))

    def run_it(self, *argv, code=0):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            got = pt.main(list(argv))
        self.out += out.getvalue()
        self.assertEqual(got, code, out.getvalue())
        return out.getvalue()

    def sent(self):
        log = self.dir / "sent.jsonl"
        return [{**(s := json.loads(line)), "card": cardlib.decode_card_url(s["url"])} for line in log.read_text().splitlines()] if log.exists() else []

    def plan(self, *more):
        return self.run_it("plan", "--phone", "robin", *more).split()[1]

    def begin(self, *only):
        self.run_it("start", self.plan(*(("--only", *only) if only else ())))
        self.tap("start")
        self.assertIn("PASS", self.run_it("wait"))

    def report(self):
        return self.run_it("report")

    # --- the phone

    def tap(self, action, values=None, *, sent=None, chat=1, who=1, at=None, rowid=None):
        """An answer to a card, the latest unless `sent` says which: a row as Messages stores it."""
        s = sent or self.sent()[-1]
        result = {"actionId": action, "renderer": 2, "at": 1, **({"values": values} if values else {})}
        url = cardlib.PLAIN + pt.cardlib.base64.b64encode(json.dumps({**s["card"], "result": result}).encode()).decode()
        payload = plistlib.dumps({"$objects": ["$null", {"NS.keys": [plistlib.UID(2)], "NS.objects": [plistlib.UID(3)]}, "URL", url],
                                  "$top": {"root": plistlib.UID(1)}}, fmt=plistlib.FMT_BINARY)
        date = int((self.clock.now if at is None else at) - 978307200) * 10**9
        with contextlib.closing(sqlite3.connect(self.db)) as con:
            row = con.execute("INSERT INTO message VALUES (NULL,?,0,?,2,?,?,?,?)",
                              (f"TAP-{time.time_ns()}", s["replace"] or s["guid"], payload, BALLOON, who, date)).lastrowid
            if chat:
                con.execute("INSERT INTO chat_message_join VALUES (?,?)", (chat, row))
            con.commit()
        return row

    def sql(self, text, *values):
        with contextlib.closing(sqlite3.connect(self.db)) as con:
            con.execute(text, values)
            con.commit()


class WholeRunTests(PhoneTestCase):
    def test_every_scenario_passes_with_a_phone_that_works(self):
        plan = self.run_it("plan", "--phone", "robin", "--about", "app 0.0.12")
        self.assertEqual(self.sent(), [], "a plan sends nothing")
        self.assertIn("Not in  full-ring, voiceover", plan)
        self.run_it("start", plan.split()[1])
        self.tap("start")
        self.run_it("wait")
        while "# Phone test" not in (out := self.run_it("next")):
            step = json.loads((self.data / "run.json").read_text())["waiting"]["step"]
            self.assertIn(f"TELL    {step['tell']}\n", out)
            if "pass" in step:
                self.tap(step["pass"], step.get("values"))
            waited = self.run_it("wait", "--seconds", "90")
            self.assertRegex(waited, "PASS|OK")
            self.assertIn(step.get("after", ""), waited)
        self.assertIn("# Phone test: 9 passed\n", out, "no remarks")
        self.assertIn("app 0.0.12", out)
        self.assertIn('Tapped "Still picked"; sent time 6:45', out)
        self.assertEqual((self.data / "reports" / os.listdir(self.data / "reports")[0]).read_text().strip(), out.split("\nSAVED")[0].strip())
        sent = self.sent()
        self.assertIn(f"{len(sent)} of at most {len(sent) + pt.SPARE} messages", out)
        self.assertIn(f"at most {len(sent) + pt.SPARE} iMessage cards: {len(sent)} planned", plan)
        self.assertEqual({(s["chat"], s["balloon"]) for s in sent}, {(SAM, BALLOON)})
        for s in sent:
            self.assertRegex(s["card"]["id"], r"^phonetest-[0-9a-f]{6}-\d+$")
            self.assertLessEqual(s["card"]["exp"], self.clock.now + pt.RUN_SECONDS, "no test card outlives its run")
        updates = [s for s in sent if s["replace"]]
        self.assertEqual(len(updates), 2)
        for s in updates:
            first = next(x for x in sent if x["guid"] == s["replace"])
            self.assertEqual((s["card"]["id"], s["card"]["summary"]), (first["card"]["id"], first["card"]["summary"]))
        self.assertEqual([p.name for p in self.data.iterdir() if p.name in ("cards.json", "plan.json") or p.name.endswith(".url")], [])

    def test_an_optional_scenario_runs_when_named(self):
        self.begin("full-ring")
        self.run_it("next")
        self.tap("inside")
        out = self.run_it("wait")
        self.assertIn("PASS    full-ring", out)
        self.assertIn("put the text size back", out)

    def test_not_now_ends_the_run_and_nothing_more_is_sent(self):
        self.run_it("start", self.plan())
        self.assertIn("still waiting", self.run_it("next", code=1))
        self.tap("decline")
        self.assertIn("nothing more is sent", self.run_it("wait"))
        for command in (["next"], ["retry"], ["wait"]):
            self.assertIn("that run is over", self.run_it(*command, code=1))
        self.assertEqual(len(self.sent()), 1)
        self.assertIn("1 passed, 8 not run", self.report())

    def test_a_scenario_ends_at_its_first_failure(self):
        self.begin("update-and-close", "link")
        self.run_it("next")
        self.tap("unseen")
        self.assertIn('FAIL    update-and-close: Tapped "I don\'t"', self.run_it("wait"))
        self.assertIn("link", self.run_it("next"))
        self.tap("opened")
        self.run_it("wait")
        self.assertIn("2 passed, 1 failed", self.run_it("next"))

    def test_what_a_failure_reports(self):
        for action, values, said in (("lost", {"time": "6:45"}, 'Tapped "Not picked"; sent time 6:45'),
                                     ("kept", {"time": "7:30"}, 'time came back as "7:30", not "6:45"'),
                                     ("kept", None, 'time came back as "", not "6:45"')):
            with self.subTest(said):
                self.begin("pick-kept")
                self.run_it("next")
                self.tap(action, values)
                self.assertIn("FAIL", self.run_it("wait"))
                self.assertIn(said, self.run_it("stop"))

    def test_what_they_write_is_in_the_report_without_numbers_or_line_breaks(self):
        self.begin("buttons-larger-text")
        self.run_it("next")
        self.tap("wrong", {"note": f"Open to answer | only\n# no, call {SAM}"})
        self.run_it("wait")
        self.assertIn('They wrote: "Open to answer \\| only # no, call [number]"', self.run_it("next"))


class AnswerTests(PhoneTestCase):
    def test_only_the_approved_phone_answering_this_runs_card_counts(self):
        self.begin("link")
        self.run_it("next")
        self.tap("opened", chat=2, who=2)                                    # a group
        self.tap("opened", sent={**self.sent()[-1], "guid": "NOT-OURS"})      # some other card
        self.tap("page")                                                      # not a button that answers
        self.assertIn("no answer yet", self.run_it("wait"))
        self.sql("INSERT INTO chat VALUES (3, ?)", f"any;-;{OTHER}")
        self.tap("opened", chat=3, who=2)
        self.assertIn("WAITING", self.run_it("wait"))
        self.tap("opened")
        self.assertIn("PASS", self.run_it("wait"))
        self.assertIn("another address or chat", self.run_it("next"))

    def test_an_answer_counts_once_its_chat_is_filled_in(self):
        self.begin("link")
        self.run_it("next")
        row = self.tap("opened", chat=None)
        self.assertIn("WAITING", self.run_it("wait"))
        self.sql("INSERT INTO chat_message_join VALUES (1, ?)", row)
        self.assertIn("PASS", self.run_it("wait"))

    def test_an_answer_is_still_there_if_wait_is_killed_before_recording_it(self):
        self.begin("link")
        self.run_it("next")
        self.tap("opened")
        with mock.patch.object(pt, "settle", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.run_it("wait")
        self.assertIn("PASS", self.run_it("wait"))

    def test_an_answer_to_the_version_before_an_update_does_not_count(self):
        self.begin("update-and-close")
        self.run_it("next")
        first = self.sent()[-1]
        self.tap("seen")
        self.run_it("wait")
        self.run_it("next")
        self.tap("unseen", sent=first)
        self.assertIn("WAITING", self.run_it("wait"))
        self.tap("same")
        self.assertIn("OK", self.run_it("wait"))

    def test_an_expired_card_passes_by_taking_no_answer(self):
        self.begin("expired")
        self.run_it("next")
        self.assertIn("it expires in", self.run_it("wait", "--seconds", "20"))
        self.assertIn("passes by itself", self.run_it("record", "pass", "fine", code=1))
        self.assertIn("No answer came before it expired", self.run_it("wait"))

    def test_a_tap_before_it_expired_is_not_a_test_of_it(self):
        self.begin("expired")
        self.run_it("next")
        self.tap("early")
        self.assertIn("retry", self.run_it("wait"))
        self.run_it("next")
        self.assertIn("1 passed, 1 not tested", self.report())

    def test_an_expired_card_that_takes_an_answer_fails_even_if_the_person_says_it_did_not(self):
        self.begin("expired")
        self.run_it("next")
        expired = self.sent()[-1]
        self.run_it("wait", "--seconds", "90")
        self.run_it("next")
        self.tap("early", sent=expired)
        self.tap("expired")
        self.assertIn("FAIL", self.run_it("wait"))
        self.assertIn("took an answer after it had expired", self.run_it("next"))

    def test_what_is_said_in_chat_is_marked_as_that(self):
        self.begin("link", "pick-kept")
        self.run_it("next")
        self.run_it("record", "note", "the header is close to the icon")
        self.assertIn("FAIL", self.run_it("record", "fail", f"blank, says {SAM}"))
        self.assertIn("no card is waiting", self.run_it("record", "pass", "yes", code=1))
        self.run_it("next")
        self.run_it("record", "pass", "they read it out")
        out = self.run_it("next")
        for line in ("Said in chat: blank, says [number]", "Said in chat: they read it out", "- pick-kept: the header is close to the icon"):
            self.assertIn(line, out)
        self.assertIn("2 passed, 1 failed, with 1 remark\n", out, "a pass doesn't hide what they said about it")


class ConsentTests(PhoneTestCase):
    def refused(self, *argv, because):
        before = len(self.sent())
        self.assertIn(because, self.run_it(*argv, code=1))
        self.assertEqual(len(self.sent()), before, "nothing was sent")

    def test_a_run_starts_only_from_the_plan_that_was_approved(self):
        self.refused("start", "0123456789", because="no plan")
        first = self.plan("--only", "link")
        second = self.plan()
        self.refused("start", first, because="isn't the latest plan's")
        plan = json.loads((self.data / "plan.json").read_text())
        (self.data / "plan.json").write_text(json.dumps({**plan, "cap": 500}))
        self.refused("start", second, because="isn't the latest plan's")
        code = self.plan()
        self.clock.now += pt.PLAN_SECONDS + 1
        self.refused("start", code, because="two hours old")

    def test_a_plan_starts_one_run(self):
        code = self.plan()
        self.run_it("start", code)
        self.refused("start", code, because="under way")
        self.run_it("stop")
        self.refused("start", code, because="no plan")

    def test_the_phone_cannot_change_after_the_plan(self):
        code = self.plan()
        self.settings(phones={"robin": OTHER})
        self.refused("start", code, because="settings have changed")
        self.settings()
        self.run_it("start", code)
        self.settings(phones={"robin": OTHER})
        self.refused("retry", because="isn't the one this run was approved for")
        self.refused("start", code, because="under way")
        self.assertIn("not run", self.run_it("stop"), "it can always be stopped")

    def test_only_a_phone_in_the_settings(self):
        self.refused("plan", "--phone", SAM, because='no phone called "[number]"')
        self.refused("plan", "--phone", "alex", because="There: robin")

    def test_the_first_card_has_to_be_tapped(self):
        self.run_it("start", self.plan())
        self.refused("next", because="still waiting")
        self.refused("skip", because="can't be skipped")
        self.refused("record", "pass", "they said go", because="only a tap on Start")
        self.assertIn("run is over", self.run_it("record", "fail", "blank"))
        self.refused("next", because="that run is over")

    def test_never_more_messages_than_approved(self):
        self.begin("link")
        self.run_it("next")
        for _ in range(pt.SPARE):
            self.run_it("retry")
        self.refused("retry", because="sent the 6 messages it was approved for")
        self.assertEqual(len(self.sent()), 2 + pt.SPARE)
        self.tap("opened")
        self.assertIn("PASS", self.run_it("wait"), "the last card can still be answered")
        self.refused("retry", because="approved for")
        self.assertIn("2 passed", self.run_it("next"), "a repeat that can't be sent leaves the result alone")

    def test_a_send_that_fails_uses_up_the_allowance(self):
        self.begin("link")
        self.mode(send="refuse")
        for _ in range(1 + pt.SPARE):
            self.assertIn("imsg refused to send: (not_started) no chat for [number] in [id]", self.run_it("next", code=1))
        self.assertIn("approved for", self.run_it("next", code=1))
        self.assertEqual(len(self.sent()), 2 + pt.SPARE)

    def test_nothing_is_sent_or_read_after_two_hours(self):
        self.begin("link", "pick-kept")
        self.run_it("next")
        self.clock.now += pt.RUN_SECONDS
        self.tap("opened")
        self.refused("wait", because="that run is over")
        self.refused("next", because="that run is over")
        self.assertIn("Ended because its two hours were up", self.report())

    def test_an_unfinished_old_run_makes_way(self):
        self.run_it("start", self.plan())
        self.clock.now += pt.RUN_SECONDS
        self.run_it("start", self.plan())
        self.assertEqual(len(list(self.data.glob("reports/*.md"))), 1)

    def test_a_gateway_on_this_mac_has_to_be_accepted(self):
        code = self.plan()
        self.gateway = True
        self.refused("plan", "--phone", "robin", because="gateway is running")
        self.refused("start", code, because="gateway has started")
        self.assertIn("blank message", self.run_it("plan", "--phone", "robin", "--with-gateway"))
        self.run_it("start", self.plan("--with-gateway"))
        out = self.run_it("stop")
        self.assertIn("gateway was running", out)
        self.assertIn("1 not finished, 8 not run", out, "a card that went out isn't one that never did")

    def test_a_mac_that_is_not_ready_starts_nothing(self):
        code = self.plan()
        self.mode(status={"version": "0.21.9"})
        self.refused("start", code, because="can't send cards")
        self.mode(status={"version": "0.22.1", "v2_ready": True, "selectors": {"extensionBalloonMessage": True}})
        self.run_it("start", code)

    def test_one_command_at_a_time(self):
        with pt.alone():
            self.refused("plan", "--phone", "robin", because="still running")


class SendTests(PhoneTestCase):
    def test_a_send_that_may_have_arrived_is_said_to_and_can_be_repeated(self):
        for how, says in (("no id", "no message id"), ("garbage", "can't be read"), ("lost reply", "no reply"), ("hang", "didn't finish")):
            with self.subTest(how), mock.patch.object(pt, "SEND_SECONDS", 1):
                self.begin("link")
                self.mode(send=how)
                out = self.run_it("next", code=1)
                self.assertIn(says, out)
                self.assertIn("may or may not have arrived", out)
                self.mode(send="ok")
                self.run_it("retry")
                self.tap("opened")
                self.assertIn("PASS", self.run_it("wait"))
                self.run_it("next")

    def test_a_refusal_is_cut_short_only_after_the_number_is_out(self):
        self.begin("link")
        self.mode(send="long refusal")
        self.assertNotRegex(self.run_it("next", code=1), r"\d+x")

    def test_the_first_card_can_be_repeated(self):
        code = self.plan()
        self.mode(send="refuse")
        self.assertIn("send that phone one ordinary message", self.run_it("start", code, code=1))
        self.assertIn("retry", self.run_it("next", code=1))
        self.assertIn("THEN    retry", self.run_it("status"))
        self.mode(send="ok")
        self.run_it("retry")
        self.assertIn("Ready to test?", self.run_it("status"))
        self.tap("start")
        self.assertIn("PASS", self.run_it("wait"))

    def test_a_second_try_starts_the_scenario_over_and_says_so(self):
        self.begin("asks-twice", "link")
        self.run_it("next")
        self.tap("delete")
        self.run_it("wait")
        self.run_it("next")
        self.tap("wrong")
        self.assertIn("FAIL", self.run_it("wait"))
        self.run_it("retry")
        self.assertEqual(self.sent()[-1]["card"]["body"][0]["title"], "Pretend delete")
        self.assertIsNone(self.sent()[-1]["replace"], "as a new card")
        self.tap("delete")
        self.run_it("wait")
        self.run_it("next")
        self.tap("erase")
        self.assertIn("PASS", self.run_it("wait"))
        self.assertIn('Second try. The first failed: Tapped "Not right"', self.report())

    def test_a_scenario_can_be_left_out(self):
        self.begin("link", "pick-kept")
        self.assertIn("skipped", self.run_it("skip", "no browser"))
        self.run_it("next")
        self.run_it("skip")
        self.assertIn("nothing left", self.run_it("skip", code=1))
        self.assertIn("1 passed, 2 skipped", self.run_it("next"))


class SetupTests(PhoneTestCase):
    def test_init_makes_a_private_file_once(self):
        (self.data / "settings.json").unlink()
        self.assertIn("Run `init`", self.run_it("check", code=1))
        self.assertIn("by hand", self.run_it("init"))
        path = self.data / "settings.json"
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertIn("needs a change", self.run_it("check", code=1))
        self.settings()
        before = path.read_text()
        self.run_it("init")
        self.assertEqual(path.read_text(), before)

    def openclaw(self, **config):
        (self.data / "settings.json").unlink(missing_ok=True)
        path = self.dir / "openclaw.json"
        path.write_text(json.dumps(config))
        os.environ["OPENCLAW_CONFIG_PATH"] = str(path)
        return lambda: json.loads((self.data / "settings.json").read_text())

    def test_init_takes_what_openclaw_already_knows(self):
        plugin = {"plugins": {"entries": {"clawcards": {"config": {"teamId": TEAM, "imsgPath": str(self.imsg), "chatDbPath": str(self.db)}}}}}
        made = self.openclaw(**plugin, channels={"imessage": {"allowFrom": ["imessage:+1 (555) 000-0001"]}})
        self.assertIn("nickname and number", self.run_it("init"))
        self.assertEqual(made(), {"teamId": TEAM, "phones": {"nickname": ""}, "imsg": str(self.imsg), "chatDb": str(self.db)}, "no number unasked")
        (self.data / "settings.json").unlink()
        self.assertIn("robin", self.run_it("init", "--phone", "robin"))
        self.assertEqual(made()["phones"], {"robin": SAM})
        self.assertIn("Ready.", self.run_it("check"))

    def test_init_never_picks_between_people(self):
        for allowed in ([SAM, OTHER], [SAM, "*"], ["*"], ["chat_id:4"], [], None, "x"):
            with self.subTest(allowed):
                self.openclaw(channels={"imessage": {"allowFrom": allowed}})
                self.assertIn("exactly one", self.run_it("init", "--phone", "robin", code=1))
                self.assertFalse((self.data / "settings.json").exists())

    def test_init_makes_a_blank_file_without_a_config_it_can_read(self):
        for text in ("{", "[]", '{"plugins": []}', '{"plugins": {"entries": {"clawcards": null}}}'):
            with self.subTest(text):
                made = self.openclaw()
                (self.dir / "openclaw.json").write_text(text)
                self.run_it("init")
                self.assertEqual(made(), pt.TEMPLATE)

    def test_init_sends_to_the_app_the_plugin_sends_to(self):
        def config(balloon):
            return {"plugins": {"entries": {"clawcards": {"config": {"teamId": "ZZZZZ99999", "balloonId": balloon}}}}}
        made = self.openclaw(**config(pt.BALLOON.format(TEAM)))
        self.assertIn('"teamId"', self.run_it("init"))
        self.assertEqual(made()["teamId"], TEAM, "balloonId wins, as in the plugin")
        self.openclaw(**config(pt.BALLOON.format(TEAM).replace("quietnebula", "example")))
        self.assertIn("another app", self.run_it("init", code=1))
        self.assertFalse((self.data / "settings.json").exists())

    def test_no_team_id_means_the_app_store_app(self):
        source = (ROOT / "src" / "config.ts").read_text()
        self.assertIn(f'DEFAULT_TEAM_ID = "{pt.DEFAULT_TEAM_ID}"', source, "the plugin and the phone test send to the same app")
        for change in ({"teamId": ""}, {}):
            with self.subTest(change):
                self.settings(**change)
                if not change:
                    path = self.data / "settings.json"
                    path.write_text(json.dumps({k: v for k, v in json.loads(path.read_text()).items() if k != "teamId"}))
                self.assertIn("Ready.", self.run_it("check"))
                self.assertIn(pt.DEFAULT_TEAM_ID, json.dumps(pt.load_settings(), default=str))
        self.openclaw(channels={"imessage": {"allowFrom": [SAM]}})
        self.assertIn("THEN", self.run_it("init", "--phone", "robin"))

    def test_wrong_settings_are_named_without_showing_a_number(self):
        for change, says in (({"teamId": "short"}, "10-character"), ({"phones": {}}, "empty"), ({"phones": {"robin": "555 000 0002"}}, "country code"),
                             ({"phones": {"robin": 5}}, "country code"),
                             ({"phones": {"robin": " "}}, '"robin" has no number yet'), ({"phones": {"robin": "15550000002"}}, "start with +"), ({"phones": {OTHER: OTHER}}, "nickname"),
                             ({"phones": {"a 5550000002": OTHER}}, "nickname"), ({"phones": ["robin"]}, 'needs "phones"')):
            with self.subTest(says):
                self.settings(**change)
                self.assertIn(says, self.run_it("check", code=1))

    def test_check_says_what_is_missing_and_sends_nothing(self):
        ready = {"version": "0.22.1", "v2_ready": True, "selectors": {"extensionBalloonMessage": True}}
        self.assertIn("Ready.", self.run_it("check"))
        for status, says in (({}, "imsg isn't installed"), ({**ready, "version": "0.9.30"}, "imsg 0.9.30 can't send cards"),
                             ({**ready, "selectors": {}}, "isn't connected"), ({**ready, "v2_ready": False}, "isn't connected")):
            with self.subTest(says):
                self.mode(status=status)
                with mock.patch.object(pt, "output_of", side_effect=self.output_of("System Integrity Protection status: disabled.")):
                    out = self.run_it("check", code=1)
                self.assertIn(says, out)
                self.assertIn("1 to fix", out)
        with mock.patch.object(pt, "output_of", side_effect=self.output_of("System Integrity Protection status: enabled.")):
            self.assertIn("System Integrity Protection is on", self.run_it("check", code=1))
        self.mode(status=ready)
        self.gateway = True
        self.assertIn("gateway is running here", self.run_it("check"))
        self.settings(chatDb=str(self.dir / "none.db"))
        self.assertIn("Full Disk Access", self.run_it("check", code=1))
        self.assertEqual(self.sent(), [])

    @staticmethod
    def output_of(csrutil):
        real = pt.output_of
        return lambda *cmd: csrutil if cmd[0] == "csrutil" else real(*cmd)

    def test_a_gateway_is_noticed_by_its_port_or_its_process(self):
        with socket.create_server(("127.0.0.1", 0)) as server, mock.patch.object(pt, "GATEWAY_PORT", server.getsockname()[1]):
            self.assertTrue(GATEWAY_RUNNING())
        # As its service runs it. Nothing here listens on a port.
        service = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)", "/x/openclaw/dist/index.js", "gateway", "--port", "1"])
        try:
            with mock.patch.object(pt, "GATEWAY_PORT", 1):
                self.assertTrue(GATEWAY_RUNNING())
        finally:
            service.kill()
            service.wait()
        with mock.patch.object(pt, "GATEWAY_PORT", 1):
            with mock.patch.object(pt, "output_of", return_value=None):
                self.assertFalse(GATEWAY_RUNNING())
            with mock.patch.object(pt, "output_of", return_value="123\n"):
                self.assertTrue(GATEWAY_RUNNING())

    def test_clean_hides_people_and_ids_and_leaves_the_rest(self):
        for text, shown in ((f"to {SAM}.", "to [number]."), ("(555) 000-0001 x", "[number] x"), ("iMessage;-;+15550000001", "iMessage;-;[number]"),
                            ("a@b.example said", "[address] said"), (f"id {BALLOON}", f"id {BALLOON.replace(TEAM, '[team]')}"),
                            ("6:45 on 0.1.0-beta.12, iOS 27.2, 300 pt", "6:45 on 0.1.0-beta.12, iOS 27.2, 300 pt")):
            self.assertEqual(pt.clean(text), shown)


class SkillTests(unittest.TestCase):
    def test_the_skills_header_is_plain_yaml(self):
        header = (ROOT / ".claude" / "skills" / "phone-test" / "SKILL.md").read_text(encoding="utf-8").split("---\n")[1]
        for line in header.splitlines():
            value = line.split(": ", 1)[1]
            self.assertTrue(value.startswith('"') and value.endswith('"') or ": " not in value, line)


class ScenarioTests(unittest.TestCase):
    def test_the_scenarios_here_are_sound(self):
        found = pt.load_scenarios()
        self.assertGreaterEqual(len(found), 9)
        self.assertEqual(pt.scenario_problems({k: v for k, v in pt.READY.items() if k != "name"}), [])

    def test_a_mistake_in_a_scenario_is_refused(self):
        good = json.loads((pt.SCENARIOS / "40-update-and-close.json").read_text())
        self.assertEqual(pt.scenario_problems(good), [])
        def broken(change):
            scenario = copy.deepcopy(good)
            change(scenario["steps"], scenario)
            return " ".join(pt.scenario_problems(scenario))
        for says, change in (
            ("it takes", lambda steps, s: s.update(name="x")),
            ('"steps" must be a list', lambda steps, s: s.update(steps=[])),
            ("isn't a button that answers", lambda steps, s: steps[0].update({"pass": "nope"})),
            ('either "pass" or "expires"', lambda steps, s: steps[0].update(expires=5)),
            ('needs "tell"', lambda steps, s: steps[0].pop("tell")),
            ("it takes \"card\"", lambda steps, s: steps[0].update(expect="x")),
            ("unknown field 'colour'", lambda steps, s: steps[0]["card"].update(colour="red")),
            ("other ids than the card it replaces", lambda steps, s: steps[1]["card"]["actions"][1].update(id="seen")),
            ("keeps the first card's summary", lambda steps, s: steps[1]["card"].update(summary="Another")),
            ("no card before it to replace", lambda steps, s: steps[0].update(replace=True)),
            ("no card before it to close", lambda steps, s: steps.insert(0, {"close": {"label": "x", "tone": "good"}})),
            ("a card must follow", lambda steps, s: steps.pop()),
            ('with a "label" and a "tone"', lambda steps, s: steps[2]["close"].pop("tone")),
        ):
            with self.subTest(says):
                self.assertIn(says, broken(change))

    def test_a_broken_file_is_named(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(pt, "SCENARIOS", Path(d)):
            (Path(d) / "10-ready.json").write_text((ROOT / "phone-test" / "scenarios" / "70-link.json").read_text())
            with self.assertRaisesRegex(pt.Stop, "10-ready.json: another scenario has its name"):
                pt.load_scenarios()
            (Path(d) / "10-ready.json").write_text("{")
            with self.assertRaisesRegex(pt.Stop, "10-ready.json isn't valid JSON"):
                pt.load_scenarios()


if __name__ == "__main__":
    unittest.main()
