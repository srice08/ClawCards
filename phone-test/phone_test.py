#!/usr/bin/env python3
"""Test ClawCards on a real iPhone, with a person holding it.

An agent (or you) runs one command at a time on the Mac that has Messages.
Each prints what to tell the person and what to run next. Guide: README.md
beside this file.

  phone_test.py init                    make the settings file, from OpenClaw's where it can
  phone_test.py check                   can this Mac send cards? sends nothing
  phone_test.py list                    the scenarios
  phone_test.py plan --phone NAME       what a run would send; sends nothing
  phone_test.py start CODE              begin the run a person approved
  phone_test.py wait                    wait up to a minute for the answer
  phone_test.py next                    send the next card
  phone_test.py record fail "blank"     what the person said, instead of tapping
  phone_test.py retry | skip            the scenario again, or not at all
  phone_test.py status | stop | report

Real messages go out only in a run, and a run does only what its plan says:
one phone from the settings file, the listed scenarios, a most number of
messages and an end time. Nothing here prints phone numbers, email addresses
or message ids.
"""
import argparse
import contextlib
import fcntl
import hashlib
import json
import os
import re
import secrets
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "examples"))
import card_loop  # noqa: E402
import cardlib  # noqa: E402
import watch_results  # noqa: E402

# In the home folder, not the repo: it holds phone numbers, and every checkout shares it.
DATA = Path.home() / ".clawcards" / "phone-test"
SCENARIOS = HERE / "scenarios"

BALLOON = "com.apple.messages.MSMessageExtensionBalloonPlugin:{}:com.quietnebula.clawcards.messages"
MIN_IMSG = "0.22.0"
GATEWAY_PORT = 18789         # OpenClaw's default
PLAN_SECONDS = 2 * 60 * 60   # how long an approval is good for
RUN_SECONDS = 2 * 60 * 60
OUT_OF_TIME = "its two hours were up"
SEND_SECONDS = 60
SPARE = 4                    # messages a run may send beyond its plan, for repeats
POLL_SECONDS = 2
ANSWER_KINDS = ("confirm", "choice", "submit")   # the actions that send an answer

DEFAULT_TEAM_ID = "57XDD4HMEP"   # the App Store app's; the same as in src/config.ts
TEMPLATE = {"teamId": "", "phones": {"nickname": ""}, "imsg": "", "chatDb": ""}
BLANK = ("If it's blank: force-quit Messages on the iPhone, open it again, and run `retry`. "
         "If it never shows, run `record fail` with what they see.")


class Stop(Exception):
    """Something the person or agent has to sort out first."""


class Unsure(Stop):
    """A send that may have arrived."""


# --- Privacy ------------------------------------------------------------------

def clean(text):
    """`text` without phone numbers, addresses, message ids or the Team ID."""
    text = re.sub(r"[^\s<>\"']+@[^\s<>\"']+", "[address]", str(text))
    text = re.sub(r"\b[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}\b", "[id]", text)
    text = re.sub(r"(BalloonPlugin:)\w+", r"\1[team]", text)
    number = lambda m: "[number]" if len(re.sub(r"\D", "", m[0])) >= 7 else m[0]
    return re.sub(r"\+?\(?\d[\d\s().-]{5,}\d", number, text)


def one_line(text):
    return " ".join(clean(text).split())


# --- Settings -----------------------------------------------------------------

HANDLE = re.compile(r"\+\d{7,15}|[^\s@;:]+@[^\s@;:]+")


def handle(value):
    """A phone number or email address the way Messages writes it."""
    value = value.strip()
    return re.sub(r"[\s().-]", "", value) if re.fullmatch(r"[+\d\s().-]+", value) else value.lower()


def write_private(path, text):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    part = path.with_name(path.name + ".part")
    with os.fdopen(os.open(part, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        f.write(text)
    part.replace(path)


def find_imsg(path):
    """The imsg to run. Over ssh the PATH is often too short to have Homebrew's."""
    if path:
        return os.path.expanduser(path)
    places = ("/opt/homebrew/bin/imsg", "/usr/local/bin/imsg")
    return shutil.which("imsg") or next((p for p in places if os.access(p, os.X_OK)), "imsg")


def openclaw_config(*path):
    """One value from OpenClaw's config on this Mac, or None. Nothing else in it is kept or shown."""
    try:
        value = json.loads(Path(os.environ.get("OPENCLAW_CONFIG_PATH") or Path.home() / ".openclaw" / "openclaw.json").read_text())
    except (OSError, ValueError):   # none here, or written as JSON5: it's filled in by hand then
        return None
    for key in path:
        value = value.get(key) if isinstance(value, dict) else None
    return value


def load_settings():
    path = DATA / "settings.json"
    try:
        raw = json.loads(path.read_text())
    except FileNotFoundError:
        raise Stop("there are no settings yet. Run `init`, then fill in the file it names.") from None
    except json.JSONDecodeError as e:
        raise Stop(f"{path} isn't valid JSON (line {e.lineno}).") from None
    if not isinstance(raw, dict) or not isinstance(raw.get("phones"), dict):
        raise Stop(f'{path} needs "phones".')
    wrong = []
    team = raw.get("teamId", "")
    if team == "":
        team = DEFAULT_TEAM_ID
    if not isinstance(team, str) or not re.fullmatch(r"[A-Z0-9]{10}", team):
        wrong.append('"teamId" must be the ClawCards app\'s 10-character Apple Team ID, or empty for the App Store app')
    phones = {}
    for name, value in raw["phones"].items():
        # The name is printed, so it mustn't be a number itself.
        if not re.fullmatch(r"[A-Za-z][A-Za-z0-9 -]{0,29}", name) or clean(name) != name:
            wrong.append("each phone's name must be a nickname, not a number or an address")
        elif value == "" or isinstance(value, str) and not value.strip():
            wrong.append(f'"{name}" has no number yet: put it between the quotes after the colon')
        elif isinstance(value, str) and re.fullmatch(r"\d+", handle(value)):
            wrong.append(f'the number for "{name}" has to start with + and its country code (+1 for the US)')
        elif not isinstance(value, str) or not HANDLE.fullmatch(handle(value)):
            wrong.append(f'"{name}" needs a phone number with its country code (+1…) or an email address')
        else:
            phones[name] = handle(value)
    if not raw["phones"]:
        wrong.append('"phones" is empty')
    if wrong:
        raise Stop(f"{path} needs a change by whoever owns this Mac: " + "; ".join(wrong) + ".")
    text = lambda key: raw[key].strip() if isinstance(raw.get(key), str) else ""
    settings = {"team": team, "phones": phones, "imsg": find_imsg(text("imsg")),
                "db": os.path.expanduser(text("chatDb") or "~/Library/Messages/chat.db")}
    # What the shared example code reads.
    os.environ.update(CLAWCARDS_BALLOON=BALLOON.format(team), IMSG=settings["imsg"], CHAT_DB=settings["db"])
    cardlib.STATE = DATA / "cards.json"
    return settings


def phone_print(settings, name):
    """Changes when the phone behind a nickname, or the app it's sent for, does."""
    if name not in settings["phones"]:
        raise Stop(f'no phone called "{one_line(name)}" in the settings. There: {", ".join(settings["phones"])}.')
    return hashlib.sha256(f"{settings['team']}:{settings['phones'][name]}".encode()).hexdigest()


# --- Can this Mac send cards? ---------------------------------------------------

def output_of(*cmd):
    """What a command printed, or None if it couldn't run or failed."""
    try:
        done = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.SubprocessError):
        return None
    return done.stdout if done.returncode == 0 else None


def version_of(text):
    m = re.search(r"\d+(?:\.\d+)*", text)
    parts = [int(n) for n in m[0].split(".")] if m else []
    return parts + [0] * (3 - len(parts))


def imsg_status(path):
    out = output_of(path, "status", "--json")
    try:
        status = json.loads(out.strip().splitlines()[-1])
        return status if isinstance(status, dict) else {}
    except (AttributeError, IndexError, json.JSONDecodeError):
        return {}


def gateway_running():
    """Whether an OpenClaw gateway seems to be running on this Mac."""
    try:
        with socket.create_connection(("127.0.0.1", GATEWAY_PORT), timeout=1):
            return True
    except OSError:
        # On another port: started by hand, or as its service runs it (…/openclaw/dist/index.js gateway --port N).
        return output_of("pgrep", "-f", "openclaw-gateway|openclaw.* gateway( |$)") is not None


def checks(settings):
    """[(ok, what, how to fix it)]. Sends nothing and reads no messages."""
    found = []
    if sys.platform != "darwin":
        found.append((False, "this isn't a Mac", "run this on the Mac that's signed in to Messages"))
    status = imsg_status(settings["imsg"])
    version = status.get("version")
    if not isinstance(version, str):
        found.append((False, "imsg isn't installed, or `imsg status` fails",
                      f"install openclaw/imsg {MIN_IMSG} or later, or put its full path in the settings as \"imsg\""))
    elif version_of(version) < version_of(MIN_IMSG):
        found.append((False, f"imsg {version} can't send cards", f"update it to {MIN_IMSG} or later"))
    else:
        found.append((True, f"imsg {version}", ""))
        if status.get("v2_ready") is True and (status.get("selectors") or {}).get("extensionBalloonMessage") is True:
            found.append((True, "imsg is connected to Messages", ""))
        elif "enabled" in (output_of("csrutil", "status") or ""):
            found.append((False, "System Integrity Protection is on, so imsg can't connect to Messages",
                          "this Mac can't send cards while it's on. Turning it off makes the whole Mac less protected: that's for the "
                          "Mac's owner to decide, after reading README.md. Or have someone whose Mac is set up send to your phone"))
        else:
            found.append((False, "imsg isn't connected to Messages", "quit Messages, run `imsg launch`, then `imsg status`"))
    try:
        with open(settings["db"], "rb") as f:   # enough to know it may be read; no message is
            readable = f.read(15) == b"SQLite format 3"
    except OSError:
        readable = False
    found.append((True, "Messages' database can be read", "") if readable else
                 (False, "Messages' database can't be read, so answers won't arrive",
                  "in System Settings > Privacy & Security > Full Disk Access, add the app this runs in, then restart it. Over ssh: "
                  "General > Sharing > Remote Login > Allow full disk access for remote users"))
    return found


def require_ready(settings):
    bad = [f"{what}: {fix}" for ok, what, fix in checks(settings) if not ok]
    if bad:
        raise Stop("this Mac isn't ready. " + ". ".join(bad) + ".")


# --- Scenarios ------------------------------------------------------------------

READY = {
    "name": "ready", "title": "The first card shows up and answers",
    "steps": [{
        "card": {
            "summary": "ClawCards test: ready to start?", "tint": "#0A84FF",
            "body": [{"type": "header", "icon": "checklist", "title": "Ready to test?", "subtitle": "Cards come one at a time"}],
            "actions": [{"id": "start", "label": "Start", "kind": "confirm"}, {"id": "decline", "label": "Not now", "kind": "confirm"}],
        },
        "tell": 'A card called "Ready to test?" is on its way. Tap Start when you\'re ready.',
        "pass": "start",
    }],
}


def fill_card(step, card_id, now, ends_at):
    """The step's card as sent. Every test card expires, so none can be answered after its run."""
    exp = now + step["expires"] if "expires" in step else ends_at
    return {"v": 2, "minRenderer": 2, "footer": "ClawCards test", **step["card"], "id": card_id, "exp": int(exp)}


def answers(card):
    return {a["id"]: a["label"] for a in card["actions"] if a["kind"] in ANSWER_KINDS}


def scenario_problems(scenario):
    """What's wrong with a scenario file, in words; [] if nothing is."""
    wrong, card = [], None
    if set(scenario) - {"title", "steps", "optional"} or not isinstance(scenario.get("title"), str):
        return ['it takes "title", "steps" and "optional"']
    steps = scenario.get("steps")
    if not isinstance(steps, list) or not steps:
        return ['"steps" must be a list']
    for n, step in enumerate(steps, 1):
        bad = lambda problem: wrong.append(f"step {n}: {problem}")
        if "close" in step:
            if set(step) != {"close"} or set(step["close"]) != {"label", "tone"}:
                bad('"close" stands alone, with a "label" and a "tone"')
            elif not card:
                bad("there's no card before it to close")
            elif n == len(steps) or "card" not in steps[n] or steps[n].get("replace"):
                bad("a card must follow, asking whether it closed")
            continue
        if "card" not in step or set(step) - {"card", "tell", "pass", "values", "expires", "replace", "after"}:
            bad('it takes "card" and "tell", with "pass" or "expires", and maybe "values", "replace" or "after"')
            continue
        if not isinstance(step.get("tell"), str) or ("pass" in step) == ("expires" in step):
            bad('it needs "tell", and either "pass" or "expires"')
            continue
        filled = fill_card(step, "phonetest-000000-check", 1796025600, 1796025600)
        try:
            cardlib.card_url(filled)
        except ValueError as e:
            bad(str(e))
            continue
        if "pass" in step and step["pass"] not in answers(filled):
            bad(f'"pass" is "{step["pass"]}", which isn\'t a button that answers')
        if step.get("replace"):
            if not card:
                bad("there's no card before it to replace")
            # An answer names its button, not the version it was on.
            elif set(answers(card)) & set(answers(filled)):
                bad("its buttons need other ids than the card it replaces")
            elif card["summary"] != filled["summary"]:
                bad("an update keeps the first card's summary")
        card = filled
    return wrong


def load_scenarios():
    """{name: scenario}, in file order. The number in front of a file's name only sorts it."""
    found = {}
    for path in sorted(SCENARIOS.glob("*.json")):
        name = re.sub(r"^\d+-", "", path.stem)
        try:
            scenario = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as e:
            raise Stop(f"{path.name} isn't valid JSON (line {e.lineno}).") from None
        wrong = scenario_problems(scenario)
        if name in found or name == READY["name"]:
            wrong.append("another scenario has its name")
        if wrong:
            raise Stop(f"{path.name}: " + "; ".join(wrong))
        found[name] = {"name": name, **scenario}
    return found


# --- The plan and the run ---------------------------------------------------------

def plan_code(plan):
    return hashlib.sha256(json.dumps(plan, sort_keys=True).encode()).hexdigest()[:10]


def load_run():
    try:
        return json.loads((DATA / "run.json").read_text())
    except FileNotFoundError:
        raise Stop("no run yet. Make a plan first: `plan --phone NAME`.") from None


def save_run(run):
    write_private(DATA / "run.json", json.dumps(run, indent=1))


def finish(run, why):
    run.update(phase="done", ended=why)
    save_run(run)
    write_private(DATA / "reports" / f"{run['id']}.md", report(run))
    for leftover in [DATA / "cards.json", *DATA.glob(".phonetest-*.url")]:
        leftover.unlink(missing_ok=True)


def active_run(settings):
    """The run under way. Ends it if its time is up."""
    run = load_run()
    if run["phase"] != "done" and time.time() >= run["ends_at"]:
        finish(run, OUT_OF_TIME)
    if run["phase"] == "done":
        raise Stop("that run is over. `report` shows it; `plan` starts another.")
    if phone_print(settings, run["phone"]) != run["print"]:
        raise Stop("the phone in the settings isn't the one this run was approved for. `stop`, then make a new plan.")
    return run


@contextlib.contextmanager
def time_limit(seconds):
    def ring(*_):
        raise TimeoutError
    before = signal.signal(signal.SIGALRM, ring)
    signal.alarm(seconds)
    try:
        yield
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, before)


def require_allowance(run):
    if run["phase"] == "done" or time.time() >= run["ends_at"]:
        raise Stop("this run is over, so nothing more is sent.")
    if run["sent"] >= run["cap"]:
        raise Stop(f"this run has sent the {run['cap']} messages it was approved for. `stop` it; a new plan needs a new approval.")


def send(run, settings, card, replaces=None):
    """The only way a message leaves here. Returns the sent message's guid."""
    require_allowance(run)
    # Counted first: one that fails or hangs may still arrive.
    run["sent"] += 1
    save_run(run)
    unsure = "the card may or may not have arrived. `retry` sends it again; if both arrive, use the newer one."
    try:
        with time_limit(SEND_SECONDS):
            result = cardlib.send_card(settings["phones"][run["phone"]], card, replace_card_id=replaces)
    except TimeoutError:
        raise Unsure(f"imsg didn't finish in {SEND_SECONDS} seconds: {unsure}") from None
    except (json.JSONDecodeError, IndexError):
        raise Unsure(f"imsg's result can't be read: {unsure}") from None
    except subprocess.CalledProcessError as e:   # its own text holds the recipient
        said = one_line(e.stderr or e.stdout or "no reason given")[-400:]
        if "not_started" not in said:   # imsg says so only when it's sure nothing went
            raise Unsure(f"imsg reported a problem: {said}. So {unsure}") from None
        raise Stop(f"imsg refused to send: {said}. If it can't find the chat, send that phone one ordinary "
                   "message from Messages on this Mac first, then `retry`.") from None
    except OSError:
        raise Stop("imsg couldn't be started. Run `check`.") from None
    guid = result.get("messageGuid") or result.get("guid") or ""
    if not guid and not replaces:
        raise Unsure(f"imsg gave no message id, so its answer couldn't be matched: {unsure}")
    return guid


def scenario_at(run, at=None):
    """The scenario to send next, or the one at `at`; the first card comes before them all."""
    at = run["at"] if at is None else at
    return READY if at < 0 else run["scenarios"][at]


def result_for(run, name):
    return run["results"].setdefault(name, {"status": "", "lines": []})


def send_step(run, settings):
    """Send from where the run stands up to the next card somebody has to answer."""
    scenario = scenario_at(run)
    run["last"] = run["at"]
    result_for(run, scenario["name"])
    while True:
        step = scenario["steps"][run["step"]]
        now = time.time()
        if "close" in step:
            closed = card_loop.outcome_card(run["card"], step["close"]["label"], step["close"]["tone"])
            send(run, settings, closed, replaces=run["card"]["id"])
            run["step"] += 1
            save_run(run)
            continue
        replaces = run["card"]["id"] if step.get("replace") else None
        card = fill_card(step, replaces or f"phonetest-{run['id']}-{run['sent'] + 1}", now, run["ends_at"])
        before = watch_results.latest_rowid()
        sent = send(run, settings, card, replaces)
        # Every update, and every answer to one, points at the first card.
        guid = run["waiting"]["guid"] if replaces else sent
        run["card"] = card
        run["waiting"] = {"guid": guid, "after": before, "exp": card["exp"], "step": step, "since": now}
        run["cards"][guid] = {"scenario": scenario["name"], "exp": card["exp"], "expires": "expires" in step}
        run["phase"] = "waiting"
        save_run(run)
        return


def settle(run, status, line):
    """Record how the current step went and move on. Returns the scenario's result, or "" while it has more steps.

    A scenario ends at its first failure.
    """
    scenario = scenario_at(run)
    result = result_for(run, scenario["name"])
    result["lines"].append(line)
    run["phase"] = "idle"
    if status == "pass" and run["step"] + 1 < len(scenario["steps"]):
        run["step"] += 1
    else:
        # An earlier card may have failed it already, by taking an answer too late.
        result["status"] = result["status"] or status
        run["at"], run["step"] = run["at"] + 1, 0
    save_run(run)
    return result["status"]


# --- Answers ----------------------------------------------------------------------

def from_phone(row, wanted):
    """Whether an answer came from the approved phone: by its chat, never by what the card says."""
    chat = row["chat"].split(";-;")
    return len(chat) == 2 and card_loop.same_dm(f"any;-;{handle(chat[1])}", f"any;-;{wanted}")


def judge(waiting, card, row):
    """(status, line) for an answer to the card someone was asked to answer; None if it isn't one."""
    step, labels = waiting["step"], answers(card)
    if row["rowid"] <= waiting["after"] or row["action_id"] not in labels:
        return None   # an earlier version of the card
    line = f'Tapped "{labels[row["action_id"]]}"'
    if "expires" in step:
        if row["sent_at"] > waiting["exp"]:
            return "fail", f"{line} after the card had expired, and it was sent"
        return "not tested", f"{line} before the card expired, so that wasn't tested"
    given = row["values"] if isinstance(row["values"], dict) else {}
    wanted = step.get("values", {})
    wrong = [f'{k} came back as "{given.get(k, "")}", not "{v}"' for k, v in wanted.items() if given.get(k, "") != v]
    if wanted and not wrong:
        line += "; sent " + ", ".join(f"{k} {v}" for k, v in wanted.items())
    if wrong:
        line += "; " + ", ".join(wrong)
    if given.get("note"):
        line += f'. They wrote: "{given["note"]}"'
    return ("fail" if wrong or row["action_id"] != step["pass"] else "pass"), one_line(line)


def look(run, settings):
    """Read new answers once. Returns what settled the step: (status, line), or None."""
    wanted, waiting, found = settings["phones"][run["phone"]], run["waiting"], None
    try:
        # From the run's start each time: a row can gain its chat or its card after it appears.
        rows = list(cardlib.results_since(run["since"]))
    except sqlite3.Error:
        raise Stop("Messages' database can't be read right now. Run `wait` again; if it keeps failing, `check`.") from None
    for row in rows:
        card = run["cards"].get(row["answers_guid"])
        if row["rowid"] in run["seen"] or not card or not row["chat"]:
            continue
        run["seen"].append(row["rowid"])
        if not from_phone(row, wanted):
            run["remarks"].append("An answer came from another address or chat than the one in the settings, and didn't count.")
        elif row["answers_guid"] == waiting["guid"]:
            found = found or judge(waiting, run["card"], row)
        elif card["expires"] and row["sent_at"] > card["exp"]:
            late = result_for(run, card["scenario"])
            late["status"] = "fail"
            late["lines"].append("The card took an answer after it had expired")
    if not found and "expires" in waiting["step"] and time.time() > waiting["exp"] + 5:
        found = "pass", "No answer came before it expired"
    if not found:   # else it's saved with what it settles, so neither is lost without the other
        save_run(run)
    return found


# --- Report -----------------------------------------------------------------------

WORDS = {"pass": "passed", "fail": "failed", "skipped": "skipped", "not tested": "not tested", "": "not finished"}


def report(run):
    """Markdown to hand on: no nickname, number or message id in it."""
    rows, counts = [], {}
    for scenario in [READY, *run["scenarios"]]:
        result = run["results"].get(scenario["name"], {"status": "not run", "lines": []})
        word = WORDS.get(result["status"], result["status"])
        counts[word] = counts.get(word, 0) + 1
        said = " / ".join(result["lines"]).replace("|", "\\|") or "-"
        rows.append(f"| {word} | {scenario['title']} | {said} |")
    order = [*WORDS.values(), "not run"]
    remarks = list(dict.fromkeys(run["remarks"]))
    more = f", with {len(remarks)} remark{'s' if len(remarks) > 1 else ''}" if remarks else ""
    lines = ["# Phone test: " + ", ".join(f"{counts[w]} {w}" for w in order if w in counts) + more, ""]
    if run["about"]:
        lines.append(f"- What was tested, as told: {run['about']}")
    lines += [
        f"- Run {run['id']}, {time.strftime('%Y-%m-%d %H:%M', time.localtime(run['started']))}, "
        f"{run['sent']} of at most {run['cap']} messages sent",
        f"- Sent with imsg {run['imsg']}, from {run['source']}",
    ]
    if run["gateway"]:
        lines.append("- An OpenClaw gateway was running on the same Mac")
    if run.get("ended"):
        lines.append(f"- Ended because {run['ended']}")
    lines += ["", "| Result | Scenario | What happened |", "|---|---|---|", *rows]
    if remarks:
        lines += ["", "Remarks:", *(f"- {r}" for r in remarks)]
    return "\n".join(lines) + "\n"


# --- Commands ---------------------------------------------------------------------

def say(label, text):
    print(f"{label:<8}{text}")


def ask(run):
    """What the person has to do now, and what to run then."""
    step = run["waiting"]["step"]
    say("TELL", step["tell"])
    say("THEN", "wait")
    if run["at"] <= 0:
        say("NOTE", BLANK)


def conclude(run, status, line):
    """Record a result, and say what's next."""
    status = settle(run, status, line)
    say({"pass": "PASS", "fail": "FAIL", "": "OK"}.get(status, "NOTE"), f"{scenario_at(run, run['last'])['name']}: {line}")
    if "after" in run["waiting"]["step"]:
        say("TELL", run["waiting"]["step"]["after"])
    if status == "not tested":
        say("THEN", "retry, or next to leave it")
    elif run["at"] >= len(run["scenarios"]):
        say("THEN", "next, which ends the run and prints the report")
    else:
        say("THEN", "next")


def init(args):
    path = DATA / "settings.json"
    if path.exists():
        say("OK", f"{path} is already there; it's left as it is.")
        return
    made, taken = dict(TEMPLATE), []
    for key, theirs in (("teamId", "teamId"), ("imsg", "imsgPath"), ("chatDb", "chatDbPath")):
        value = openclaw_config("plugins", "entries", "clawcards", "config", theirs)
        if isinstance(value, str) and value:
            made[key] = value
            taken.append(f'"{key}"')
    # The plugin puts balloonId before teamId, so a test must go to the same app.
    balloon = openclaw_config("plugins", "entries", "clawcards", "config", "balloonId")
    if isinstance(balloon, str) and balloon.strip():
        team = re.fullmatch(re.escape(BALLOON).replace(r"\{\}", "([A-Z0-9]{10})"), balloon.strip())
        if not team:
            raise Stop("OpenClaw's ClawCards config has a balloonId for another app, and a phone test can only send to the ClawCards app's own bundle id.")
        made["teamId"] = team[1]
        if '"teamId"' not in taken:
            taken.append('"teamId"')
    if args.phone:
        # Who may message an agent isn't who agreed to get test cards, so never pick one of several.
        allowed = openclaw_config("channels", "imessage", "allowFrom")
        only = handle(re.sub(r"(?i)^imessage:", "", str(allowed[0]))) if isinstance(allowed, list) and len(allowed) == 1 else ""
        if not HANDLE.fullmatch(only):
            raise Stop("OpenClaw's iMessage allowFrom doesn't name exactly one person here, so there's no telling whose phone to use. "
                       "Run `init` without --phone, and fill in the number by hand.")
        made["phones"] = {args.phone: only}
        taken.append(f'the one number it takes iMessages from, as "{one_line(args.phone)}"')
    write_private(path, json.dumps(made, indent=2) + "\n")
    say("OK", f"made {path}" + (f", with {', '.join(taken)} from OpenClaw's config" if taken else ""))
    if args.phone:
        say("THEN", "check")
        return
    say("ASK", "Whoever owns this Mac fills in the rest by hand: a nickname and number for each phone "
               "whose owner agreed to get test cards. An agent mustn't choose or change a phone.")


def check(args):
    settings = load_settings()
    found = checks(settings)
    for ok, what, fix in found:
        say("ok" if ok else "FIX", what + (f"\n        {fix}" if fix else ""))
    if gateway_running():
        say("NOTE", "an OpenClaw gateway is running here; `plan` says what that means for a test")
    bad = sum(not ok for ok, _, _ in found)
    print(f"\n{bad} to fix." if bad else "\nReady. This can't check the phone: the run's first card does.")
    return 1 if bad else 0


def list_scenarios(args):
    for name, s in load_scenarios().items():
        print(f"{name:<22}{s['title']}{' (only when named)' if s.get('optional') else ''}")


def plan(args):
    settings, every = load_settings(), load_scenarios()
    mark = phone_print(settings, args.phone)
    unknown = [n for n in args.only or [] if n not in every]
    if unknown:
        raise Stop(f"no scenario called {one_line(', '.join(unknown))}. `list` shows them.")
    chosen = [s for n, s in every.items() if (n in args.only if args.only else not s.get("optional"))]
    left = [n for n, s in every.items() if s not in chosen]
    if gateway_running() and not args.with_gateway:
        raise Stop("an OpenClaw gateway is running on this Mac. A tap on a test card approves nothing there. But with ClawCards plugin "
                   "0.1.0-beta.12 or older, or none, an agent that takes messages from this phone gets each tap as a blank message, and may "
                   "reply. Stopping the gateway only puts that off: it goes back up to two hours when it starts again. Ask the Mac's owner: "
                   "update the plugin first, or accept it, and then `plan --with-gateway`.")
    planned = 1 + sum(len(s["steps"]) for s in chosen)
    made = {"phone": args.phone, "print": mark, "about": one_line(args.about), "scenarios": chosen, "cap": planned + SPARE,
            "gateway": args.with_gateway, "made": int(time.time())}
    code = plan_code(made)
    write_private(DATA / "plan.json", json.dumps(made, indent=1))
    say("PLAN", f"{code} (nothing is sent yet)")
    say("Phone", args.phone)
    if made["about"]:
        say("Testing", made["about"])
    say("Sends", f"at most {made['cap']} iMessage cards: {planned} planned, {SPARE} spare for repeats. The first asks if they're ready; "
                 "nothing more goes out unless they tap Start")
    say("Reads", "only answers to ClawCards cards that arrive during the run, from Messages' database on this Mac")
    say("Ends", "when it's done or stopped, and two hours after it starts at the latest")
    if args.with_gateway:
        say("Gateway", "running: unless its ClawCards plugin is newer than 0.1.0-beta.12, each tap may reach its agent as a blank message, "
                       "and it may reply")
    print("Checks")
    for s in chosen:
        print(f"  {s['name']:<22}{s['title']}")
    if left:
        say("Not in", ", ".join(left))
    say("ASK", f"Show this plan to the person who approves real messages. Only after their yes in chat: start {code}")


def start(args):
    settings = load_settings()
    if (DATA / "run.json").exists():
        old = load_run()
        if old["phase"] != "done" and time.time() < old["ends_at"]:
            raise Stop("a run is under way: `status` shows it, `stop` ends it.")
        if old["phase"] != "done":
            finish(old, OUT_OF_TIME)
    try:
        made = json.loads((DATA / "plan.json").read_text())
    except FileNotFoundError:
        raise Stop("there's no plan to start. Make one with `plan`, and get it approved.") from None
    if args.code != plan_code(made):
        raise Stop("that code isn't the latest plan's. Make the plan again, and get that one approved.")
    if time.time() > made["made"] + PLAN_SECONDS:
        raise Stop("that plan is more than two hours old. Make it again, and get it approved again.")
    if phone_print(settings, made["phone"]) != made["print"]:
        raise Stop("the settings have changed since the plan. Make it again, and get it approved again.")
    if gateway_running() and not made["gateway"]:
        raise Stop("an OpenClaw gateway has started on this Mac since the plan. Make it again: it says what that means.")
    require_ready(settings)
    try:
        since = watch_results.latest_rowid()
    except sqlite3.Error:
        raise Stop("Messages' database can't be read. Run `check`.") from None
    (DATA / "plan.json").unlink()   # one approval, one run
    (DATA / "cards.json").unlink(missing_ok=True)
    now = time.time()
    run = {key: made[key] for key in ("phone", "print", "about", "scenarios", "cap", "gateway")}
    commit = output_of("git", "-C", str(HERE), "rev-parse", "--short", "HEAD")
    run.update(id=secrets.token_hex(3), started=int(now), ends_at=int(now) + RUN_SECONDS, sent=0, phase="idle", at=-1, step=0, last=-1,
               since=since, seen=[], card=None, waiting=None, cards={}, results={}, remarks=[],
               imsg=imsg_status(settings["imsg"]).get("version", "?"), source=f"commit {commit.strip()}" if commit else "a copy of the repo")
    save_run(run)
    send_step(run, settings)
    say("SENT", f"the first card, to {run['phone']}")
    ask(run)


def next_card(args):
    settings = load_settings()
    run = active_run(settings)
    if run["phase"] == "waiting":
        raise Stop("the last card is still waiting for its answer: `wait`, `record`, `retry` or `skip`.")
    if run["at"] >= len(run["scenarios"]):
        finish(run, "every check was done")
        print(report(run))
        say("SAVED", DATA / "reports" / f"{run['id']}.md")
        return
    if run["at"] < 0:   # the first card didn't go
        raise Stop("the first card hasn't gone out: `retry` or `stop`.")
    send_step(run, settings)
    say("SENT", f"{scenario_at(run)['name']} ({run['at'] + 1} of {len(run['scenarios'])}): {scenario_at(run)['title']}")
    ask(run)


def wait(args):
    settings = load_settings()
    run = active_run(settings)
    if run["phase"] != "waiting":
        raise Stop("no card is waiting for an answer. Run `next`.")
    until = time.monotonic() + args.seconds
    while not (found := look(run, settings)):
        if time.time() >= run["ends_at"]:
            active_run(settings)
        if time.monotonic() >= until:
            step = run["waiting"]["step"]
            if "expires" in step:
                say("WAITING", f"it expires in {max(0, int(run['waiting']['exp'] - time.time()))} seconds. Run `wait` again")
            else:
                say("WAITING", f"no answer yet, {int((time.time() - run['waiting']['since']) // 60)} min after it was sent. Run `wait` again")
                say("NOTE", "Ask whether the card arrived. " + BLANK)
            return
        time.sleep(POLL_SECONDS)
    if run["at"] < 0 and found[0] != "pass":
        settle(run, "pass", found[1])   # the card did its job
        finish(run, "the person didn't want to start")
        say("STOP", "they tapped Not now, so the run is over and nothing more is sent.")
        return
    conclude(run, *found)


def record(args):
    settings = load_settings()
    run = active_run(settings)
    text = one_line(args.text)
    if args.result == "note":
        run["remarks"].append(f"{scenario_at(run, run['last'])['name']}: {text}")
        save_run(run)
        say("OK", "noted for the report")
        return
    if run["phase"] != "waiting":
        raise Stop('no card is waiting for a result. Use `record note "…"`.')
    if args.result == "pass" and run["at"] < 0:
        raise Stop("only a tap on Start begins the test. If the card can't be tapped, record that as a fail.")
    if args.result == "pass" and "expires" in run["waiting"]["step"]:
        raise Stop("this one passes by itself once the card has expired: `wait`.")
    line = f"Said in chat: {text}"
    if run["at"] < 0:
        settle(run, "fail", line)
        finish(run, "the first card didn't work")
        say("FAIL", "the first card didn't work, so the run is over. `report` shows it.")
        return
    conclude(run, args.result, line)


def retry(args):
    settings = load_settings()
    run = active_run(settings)
    require_allowance(run)   # before the last result is dropped
    name = scenario_at(run, run["last"])["name"]
    before = run["results"].pop(name, None)
    if before and before["status"]:
        result_for(run, name)["lines"].append(f"(Second try. The first {WORDS.get(before['status'])}: {before['lines'][-1]})")
    run.update(at=run["last"], step=0, phase="idle")
    save_run(run)
    send_step(run, settings)
    say("SENT", f"{name} again, from its start, as a new card. The older one no longer counts")
    ask(run)


def skip(args):
    settings = load_settings()
    run = active_run(settings)
    if run["at"] < 0:
        raise Stop("the first card can't be skipped: `retry` or `stop`.")
    if run["at"] >= len(run["scenarios"]):
        raise Stop("there's nothing left to skip. `next` ends the run.")
    run["last"] = run["at"]
    settle(run, "skipped", one_line(args.why) or "No reason given")
    say("OK", f"skipped {run['scenarios'][run['last']]['name']}")
    say("THEN", "next")


def stop(args):
    run = load_run()
    if run["phase"] != "done":
        finish(run, "it was stopped")
    print(report(run))
    say("SAVED", DATA / "reports" / f"{run['id']}.md")


def status(args):
    run = active_run(load_settings())
    say("RUN", f"{run['id']}: {run['sent']} of at most {run['cap']} messages sent, {int((run['ends_at'] - time.time()) // 60)} min left")
    if run["phase"] == "waiting":
        say("NOW", scenario_at(run)["title"])
        ask(run)
    else:
        say("THEN", "retry" if run["at"] < 0 else "next")


def show_report(args):
    print(report(load_run()))


def positive(text):
    seconds = int(text)
    if not 1 <= seconds <= 600:
        raise argparse.ArgumentTypeError("1 to 600")
    return seconds


def parser():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="command", required=True, metavar="COMMAND")

    def add(name, run, text):
        p = sub.add_parser(name, help=text)
        p.set_defaults(run=run)
        return p

    add("init", init, "make the settings file").add_argument(
        "--phone", metavar="NAME", help="use the one number OpenClaw takes iMessages from, under this nickname; only if its owner said so")
    add("check", check, "check this Mac; sends nothing")
    add("list", list_scenarios, "the scenarios")
    p = add("plan", plan, "what a run would send; sends nothing")
    p.add_argument("--phone", required=True, metavar="NAME", help="a nickname from the settings")
    p.add_argument("--only", nargs="+", metavar="SCENARIO", help="these scenarios, instead of all but the optional ones")
    p.add_argument("--about", default="", help='what is being tested, for the report: "app 1.2.3"')
    p.add_argument("--with-gateway", action="store_true", help="the Mac's owner accepts a gateway running here during the test")
    add("start", start, "begin an approved run").add_argument("code")
    add("wait", wait, "wait for the answer").add_argument("--seconds", type=positive, default=60)
    add("next", next_card, "send the next card, or end the run")
    p = add("record", record, "what the person said in chat")
    p.add_argument("result", choices=("pass", "fail", "note"))
    p.add_argument("text")
    add("retry", retry, "the scenario again, from its start")
    add("skip", skip, "leave this scenario out").add_argument("why", nargs="?", default="")
    add("stop", stop, "end the run; sends nothing")
    add("status", status, "where the run stands")
    add("report", show_report, "the latest run's report")
    return ap


@contextlib.contextmanager
def alone():
    """One command at a time: two at once could send a card twice."""
    DATA.mkdir(parents=True, exist_ok=True, mode=0o700)
    with open(DATA / "lock", "w") as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise Stop("another phone_test.py command is still running.") from None
        yield


def main(argv=None):
    args = parser().parse_args(argv)
    try:
        with contextlib.nullcontext() if args.command == "list" else alone():
            return args.run(args) or 0
    except Stop as e:
        say("STOP", e)
    except Exception as e:   # a traceback could show who the test is with
        say("STOP", f"something went wrong: {type(e).__name__}: {one_line(e)}")
    return 1


if __name__ == "__main__":
    sys.exit(main())
