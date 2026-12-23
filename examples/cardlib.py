"""Shared helpers for the ClawCards examples.

Sending uses `imsg send-balloon` (openclaw/imsg 0.22.0 or later, with the
private API bridge running: `imsg launch`).
Results are read from chat.db read-only: a tap on a card arrives as a new row
with our balloon id and `associated_message_guid` pointing at the card's guid.
It is type 2 while it's the session's latest message; Messages relabels it 3
once a later update (for example our own in-place update) supersedes it. The
original card row is type 3 pointing at itself (observed 2026-12-02).

Environment:
  CLAWCARDS_BALLOON      full balloon id, ...BalloonPlugin:<TEAMID>:<bundle>
                         (LOBSTER_CARDS_BALLOON still read as a fallback)
  CLAWCARDS_STATE        state file (default: examples/.state.json)
  IMSG                   imsg binary to use (default: imsg on PATH)
  CHAT_DB                chat.db path (default: ~/Library/Messages/chat.db)
  CLAWCARDS_SIM          simulator (udid or name) for the layout check
                         (default: the first booted one with the app installed)
"""
import base64
import hashlib
import zlib
import json
import math
import os
import plistlib
import re
import sqlite3
from contextlib import closing
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

MAX_CARD_JSON = 24 * 1024      # before compression
MAX_URL = 7 * 1024             # imsg send-balloon refuses above 8 KiB
COMPRESS_ABOVE = 3 * 1024      # renderer v2+ only
# An answer is the whole card plus a `result`, sent by the app through
# Messages, whose limit (MSMessage.url, 5,000 characters) is lower than imsg's.
MAX_ANSWER_URL = 5000
FIELD_ROOM = 500               # characters left for typing in each text field
PLAIN = "data:,"
DEFLATE = "data:application/vnd.lobster.card+deflate;base64,"
APP_NAME = "ClawCards"
STATE = Path(os.environ.get("CLAWCARDS_STATE") or os.environ.get("LOBSTER_CARDS_STATE") or Path(__file__).with_name(".state.json"))


def load_json(path):
    with open(path) as f:
        return json.load(f)


def balloon_id():
    value = os.environ.get("CLAWCARDS_BALLOON") or os.environ.get("LOBSTER_CARDS_BALLOON", "")
    if not value.startswith("com.apple.messages.MSMessageExtensionBalloonPlugin:"):
        raise SystemExit("set CLAWCARDS_BALLOON to ...MSMessageExtensionBalloonPlugin:<TEAMID>:<bundle>")
    return value


SCHEMA_DIR = Path(__file__).resolve().parent.parent / "schema"
_TYPES = {
    "object": lambda x: isinstance(x, dict),
    "array": lambda x: isinstance(x, list),
    "string": lambda x: isinstance(x, str),
    "boolean": lambda x: isinstance(x, bool),
    "integer": lambda x: isinstance(x, int) and not isinstance(x, bool),
    "number": lambda x: isinstance(x, (int, float)) and not isinstance(x, bool),
}
# The subset of JSON Schema the card schemas use. Any other keyword is an
# error, so a schema can't lean on a check this validator would skip.
_KEYWORDS = {"$schema", "$id", "$defs", "$ref", "title", "description", "type", "const", "enum",
             "required", "properties", "additionalProperties", "items", "minItems", "minLength",
             "minimum", "maximum", "pattern", "allOf", "if", "then"}


def load_schema(v):
    path = SCHEMA_DIR / f"card.v{v}.schema.json"
    if not path.exists():
        raise ValueError(f"no schema for card v{v!r} ({path.name})")
    return load_json(path)


def schema_errors(value, schema, root=None, path="card"):
    """Errors for `value` against `schema`, each as "<path>: <problem>"."""
    root = root or schema
    unknown = set(schema) - _KEYWORDS
    if unknown:
        raise ValueError(f"schema uses unsupported keywords {sorted(unknown)}")
    if "$ref" in schema:
        target = root
        for part in schema["$ref"].removeprefix("#/").split("/"):
            target = target[part]
        return schema_errors(value, target, root, path)
    show = lambda x: json.dumps(x, ensure_ascii=False)
    if "type" in schema and not _TYPES[schema["type"]](value):
        return [f"{path}: expected {schema['type']}, got {show(value)[:40]}"]
    if "const" in schema and value != schema["const"]:
        return [f"{path}: must be {show(schema['const'])}, got {show(value)}"]
    if "enum" in schema and value not in schema["enum"]:
        return [f"{path}: {show(value)} is not one of {', '.join(schema['enum'])}"]
    errors = []
    if isinstance(value, dict):
        props = schema.get("properties", {})
        errors += [f"{path}: missing required field {k!r}" for k in schema.get("required", []) if k not in value]
        extra = schema.get("additionalProperties", True)
        for k, item in value.items():
            if k in props:
                errors += schema_errors(item, props[k], root, f"{path}.{k}")
            elif extra is False:
                errors.append(f"{path}: unknown field {k!r}")
            elif isinstance(extra, dict):
                errors += schema_errors(item, extra, root, f"{path}.{k}")
    if isinstance(value, list):
        if len(value) < schema.get("minItems", 0):
            errors.append(f"{path}: needs at least {schema['minItems']} item(s)")
        if "items" in schema:
            for i, item in enumerate(value):
                # Name the node type in the path: body[2](row).title
                kind = f"({item['type']})" if isinstance(item, dict) and isinstance(item.get("type"), str) else ""
                errors += schema_errors(item, schema["items"], root, f"{path}[{i}]{kind}")
    if isinstance(value, str):
        if len(value) < schema.get("minLength", 0):
            errors.append(f"{path}: must not be empty")
        # JSON Schema patterns follow JavaScript: `$` is the very end, while
        # Python's also matches before a final newline ("#12AB34\n").
        match = re.search(schema["pattern"], value) if "pattern" in schema else True
        if "pattern" in schema and (not match or schema["pattern"].endswith("$") and match.end() != len(value)):
            errors.append(f"{path}: {show(value)} does not match {schema['pattern']}")
    if _TYPES["number"](value):
        if "minimum" in schema and value < schema["minimum"]:
            errors.append(f"{path}: {value} is below the minimum {schema['minimum']}")
        if "maximum" in schema and value > schema["maximum"]:
            errors.append(f"{path}: {value} is above the maximum {schema['maximum']}")
    for sub in schema.get("allOf", []):
        errors += schema_errors(value, sub, root, path)
    if "if" in schema and not schema_errors(value, schema["if"], root, path):
        errors += schema_errors(value, schema.get("then", {}), root, path)
    return errors


LOCAL_SCHEMES = ("https:", "maps:", "tel:")   # what the renderer opens (CardView.fire)


def _walk_nodes(nodes):
    for node in nodes or []:
        if not isinstance(node, dict):
            continue
        yield node
        yield from _walk_nodes(node.get("children"))
        for tab in node.get("tabs") or []:
            if isinstance(tab, dict):
                yield from _walk_nodes(tab.get("children"))


def _pick_errors(node):
    """What's wrong with the names a chips, choice or checklist node sends back.

    An answer holds the ones picked in one string, joined by commas: a comma in
    one splits it in two, an empty one reads as nothing picked, and two the same
    can't be told apart.
    """
    if node.get("type") == "checklist":
        what, names = "item id", [i.get("id") for i in node.get("items") or [] if isinstance(i, dict)]
    elif node.get("type") in ("chips", "choice"):
        what, names = "option", node.get("options") or []
    else:
        return []
    show = lambda x: json.dumps(x, ensure_ascii=False)
    where = f"{node['type']} {show(node.get('name'))}"
    errors = [f"{where} has an empty {what}"] if "" in names else []
    for n in dict.fromkeys(names):
        if "," in n:
            errors.append(f"{where}: {what} {show(n)} has a comma, which separates picks in the answer; write it without one")
        if n and names.count(n) > 1:
            errors.append(f"{where}: {what} {show(n)} is there more than once")
    return errors


def rule_errors(card):
    """Errors the schema can't express: references between fields (docs/cards.md)."""
    actions = [a for a in card.get("actions") or [] if isinstance(a, dict)]
    ids = [a.get("id") for a in actions]
    errors = [f"card.actions: duplicate action id {i!r}" for i in sorted({i for i in ids if ids.count(i) > 1})]
    for where in ("body", "expanded"):
        for node in _walk_nodes(card.get(where)):
            if node.get("type") in ("row", "button") and "action" in node and node["action"] not in ids:
                errors.append(f"card.{where}: {node['type']} names action {node['action']!r}, which the card doesn't have")
            errors += [f"card.{where}: {e}" for e in _pick_errors(node)]
    for i, a in enumerate(actions):
        if a.get("kind") == "expand" and not card.get("expanded"):
            errors.append(f"card.actions[{i}]: an expand action needs an 'expanded' view")
        if a.get("kind") == "local" and not str(a.get("url", "")).startswith(LOCAL_SCHEMES):
            errors.append(f"card.actions[{i}]: a local action needs a url starting {', '.join(LOCAL_SCHEMES)}")
        if "consequence" in a and not (a.get("destructive") is True and a.get("kind") in ("confirm", "choice", "submit")):
            errors.append(f"card.actions[{i}]: 'consequence' shows only on a destructive confirm, choice or submit action")
    if "result" in card:
        errors.append("card: 'result' is set by the phone when someone answers; don't send it")
    return errors


def validate_card(card):
    """Raise ValueError unless `card` matches the schema for its `v` and the rules between its fields."""
    if not isinstance(card, dict):
        raise ValueError("card: expected a JSON object")
    errors = schema_errors(card, load_schema(card.get("v")))
    errors = errors or rule_errors(card)
    if errors:
        more = f" (and {len(errors) - 5} more)" if len(errors) > 5 else ""
        raise ValueError("card does not match its schema:\n  " + "\n  ".join(errors[:5]) + more)


def _noise(seed, n):
    """Text of `n` characters that barely compresses, as the worst anyone types."""
    raw = b"".join(hashlib.sha256(f"{seed}:{i}".encode()).digest() for i in range(n // 32 + 1))
    return base64.b64encode(raw).decode()[:n]


def largest_answer(card):
    """(JSON bytes, URL bytes) of the biggest answer the app could send to `card`; None if it has nothing to answer.

    That's the longest action, every option picked, and FIELD_ROOM characters
    in each field. The app writes the card's JSON back longer than ours in two
    ways, counted here: `/` as `\\/`, and fractions with 17 digits (0.6 as
    0.59999999999999998). iOS compresses up to 1% worse than zlib's best, so a
    compressed one gets 2%.
    """
    actions = [a for a in card["actions"] if a["kind"] in ("confirm", "choice", "submit")]
    if not actions:
        return None
    # By its size as written: an emoji takes more room than a letter.
    longest = lambda all: max(all, key=lambda x: len(json.dumps(x)), default="")
    values = {}
    for node in [*_walk_nodes(card["body"]), *_walk_nodes(card.get("expanded"))]:
        kind = node["type"]
        if kind in ("chips", "choice"):
            values[node["name"]] = ",".join(node["options"]) if node.get("multi") else longest(node["options"])
        elif kind == "checklist":
            values[node["name"]] = ",".join(i["id"] for i in node["items"])
        elif kind == "toggle":
            values[node["name"]] = "false"
        elif kind == "field":
            values[node["name"]] = _noise(node["name"], FIELD_ROOM)
    result = {"actionId": longest(a["id"] for a in actions), "value": longest(a.get("value") or "" for a in actions),
              "values": values, "renderer": 2, "at": 1796025600.123456}
    data = _wire_json(_digits17({**card, "result": result})).replace(b"/", b"\\/")
    data = re.sub(rb'"\\u0000([^"]*)"', rb"\1", data)
    url = _pack(data, card)
    return len(data), math.ceil(len(url) * 1.02) if url.startswith(DEFLATE) else len(url)


def _digits17(x):
    """`x` with its fractions as marked strings of 17 digits: json.dumps can't be told how to write a float."""
    if isinstance(x, float) and not x.is_integer():
        return f"\0{x:.17g}"
    if isinstance(x, dict):
        return {k: _digits17(v) for k, v in x.items()}
    return [_digits17(v) for v in x] if isinstance(x, list) else x


def _wire_json(card):
    return json.dumps(card, separators=(",", ":"), sort_keys=True).encode()


def _pack(data, card):
    if len(data) > COMPRESS_ABOVE and card.get("minRenderer", 1) >= 2:
        co = zlib.compressobj(9, zlib.DEFLATED, -15)
        return DEFLATE + base64.b64encode(co.compress(data) + co.flush()).decode()
    return PLAIN + base64.b64encode(data).decode()


def card_url(card):
    """`data:,<base64 JSON>`, or raw-DEFLATE for large v2 cards (as the app's CardCodec).

    Validates the card against `schema/card.v<v>.schema.json` first: the app
    decodes leniently, so a typo sent here would arrive as a silent hole.
    """
    validate_card(card)
    data = _wire_json(card)
    if len(data) > MAX_CARD_JSON:
        raise ValueError(f"card JSON is {len(data)} bytes; the cap is {MAX_CARD_JSON}")
    url = _pack(data, card)
    if len(url) > MAX_URL:
        raise ValueError(f"card URL is {len(url)} bytes; the cap is {MAX_URL}")
    json_size, url_size = largest_answer(card) or (0, 0)
    if json_size > MAX_CARD_JSON:
        raise ValueError(f"an answer to this card could be {json_size} bytes of JSON; a phone can send back {MAX_CARD_JSON}")
    if url_size > MAX_ANSWER_URL:
        raise ValueError(f"an answer to this card could be {url_size} bytes; a phone can send back {MAX_ANSWER_URL}")
    return url


# Decoding reads answers other people send, so it has hard caps: an answer is
# the sent card plus a `result`, so allow some room, but never let a small
# compressed payload expand without bound.
MAX_DECODE_URL = 4 * MAX_URL
MAX_DECODE_JSON = 2 * MAX_CARD_JSON


def decode_card_url(url):
    if not url:
        return None
    if len(url) > MAX_DECODE_URL:
        raise ValueError(f"card URL is {len(url)} bytes; decoding stops at {MAX_DECODE_URL}")
    if url.startswith(DEFLATE):
        d = zlib.decompressobj(-15)
        raw = d.decompress(base64.b64decode(url[len(DEFLATE):].split("?")[0]), MAX_DECODE_JSON)
        if d.unconsumed_tail:  # stopped at the cap with input left over
            raise ValueError(f"card JSON inflates past {MAX_DECODE_JSON} bytes; refused")
    elif url.startswith(PLAIN):
        raw = base64.b64decode(url[len(PLAIN):].split("?")[0])
    else:
        return None
    return json.loads(raw)


def load_state():
    try:
        return json.loads(STATE.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def save_state(state):
    STATE.write_text(json.dumps(state, indent=2, sort_keys=True))


def send_card(chat, card, replace_card_id=None, dry_run=False):
    """Send `card`, or replace an earlier card in place. Returns imsg's JSON."""
    state = load_state()
    url_file = STATE.with_name(f".{card['id']}.url")
    url_file.write_text(card_url(card))
    cmd = [os.environ.get("IMSG", "imsg"), "send-balloon", "--json",
           "--chat", chat, "--balloon-id", balloon_id(), "--url-file", str(url_file),
           "--app-name", APP_NAME, "--summary", card["summary"]]
    if replace_card_id:
        prior = state.get(replace_card_id)
        if not prior:
            raise SystemExit(f"no sent card {replace_card_id!r} in {STATE}")
        cmd += ["--session", prior["session"], "--replace", prior["guid"]]
    if dry_run:
        return {"dry_run": True, "cmd": cmd}
    out = subprocess.run(cmd, check=True, capture_output=True, text=True).stdout
    result = json.loads(out.strip().splitlines()[-1])
    guid = result.get("messageGuid") or result.get("guid") or ""
    session = result.get("sessionIdentifier") or result.get("session") or ""
    entry = state.get(replace_card_id or card["id"], {})
    if not replace_card_id:
        entry = {"guid": guid, "session": session, "chat": chat}
    entry.setdefault("updates", [])
    if replace_card_id:
        entry["updates"].append(guid)
    state[replace_card_id or card["id"]] = entry
    save_state(state)
    return result


def _envelope(payload):
    archive = plistlib.loads(payload)
    objs = archive["$objects"]
    root = objs[archive["$top"]["root"].data]
    deref = lambda u: objs[u.data] if isinstance(u, plistlib.UID) else u
    env = {deref(k): deref(v) for k, v in zip(root.get("NS.keys", []), root.get("NS.objects", []))}
    url = env.get("URL")
    if isinstance(url, dict) and "NS.relative" in url:
        url = deref(url["NS.relative"])
    return url if isinstance(url, str) else None


def _answer_in(payload):
    """(card, result) in a row's payload, or None when there's no answer we can read.

    Someone else sent it: whatever is wrong with it is not an error of ours,
    and must not stop the watcher.
    """
    try:
        card = decode_card_url(_envelope(payload))
    except Exception:
        return None
    result = card.get("result") if isinstance(card, dict) else None
    return (card, result) if isinstance(result, dict) and isinstance(result.get("actionId"), str) else None


def results_since(after_rowid=0, db=None):
    """Yield card results: rows from others, with our balloon id, answering a card.

    Each result is data. Whether it counts is decided by the caller from the
    sender handle, the chat and `sent_at` (seconds since 1970; an answer sent
    after the card's `exp` came too late), never from the payload. Rows with
    no answer in them, or one that can't be read, are passed over.
    """
    db = db or os.path.expanduser(os.environ.get("CHAT_DB", "~/Library/Messages/chat.db"))
    with closing(sqlite3.connect(f"file:{db}?mode=ro", uri=True)) as con:
        rows = con.execute(
        """SELECT m.ROWID, m.guid, m.is_from_me, m.associated_message_guid, m.payload_data,
                  COALESCE(h.id, ''), COALESCE(c.guid, ''),
                  COALESCE(CASE WHEN m.date > 100000000000 THEN m.date / 1000000000 ELSE m.date END, 0) + 978307200
           FROM message m
           LEFT JOIN handle h ON h.ROWID = m.handle_id
           LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
           LEFT JOIN chat c ON c.ROWID = cmj.chat_id
           WHERE m.balloon_bundle_id = ? AND m.associated_message_type IN (2, 3) AND m.ROWID > ?
           ORDER BY m.ROWID""",
        (balloon_id(), after_rowid)).fetchall()
    for rowid, guid, from_me, assoc, payload, handle, chat, sent_at in rows:
        target = (assoc or "").split("/")[-1]
        # Messages keeps type 2 only on a session's latest update and relabels
        # earlier ones 3, so a tap superseded by our own update becomes type 3.
        # The session's original card is also type 3 but points at itself.
        if from_me or not target or target == guid:
            continue
        answer = _answer_in(payload)
        if not answer:
            continue
        card, result = answer
        yield {
            "rowid": rowid,
            "answers_guid": target,
            "sent_at": sent_at,
            "card_id": card.get("id"),
            "action_id": result.get("actionId"),
            "value": result.get("value"),
            "values": result.get("values"),
            "renderer": result.get("renderer"),
            "sender": handle,
            "chat": chat,
        }


# --- Layout check -----------------------------------------------------------
#
# Text widths, wraps and the 300 pt bubble cap can't be predicted from JSON,
# so a card's layout is measured by the real renderer: the app, launched in
# an iOS simulator with `-fitCard <json> -fitOut <dir>`, writes report.json
# (heights per bubble width, a per-node breakdown, notes) and light and dark
# PNGs. `make fit-sim` in the app's repo installs the app.

APP_ID = "com.quietnebula.clawcards"


class FitUnavailable(RuntimeError):
    """No simulator with the app is available; the layout wasn't checked."""


def _simctl(*args, **kw):
    return subprocess.run(["xcrun", "simctl", *args], capture_output=True, text=True, **kw)


def fit_simulator():
    """The udid to measure in: CLAWCARDS_SIM, else a booted one with the app."""
    if not shutil.which("xcrun"):
        raise FitUnavailable("no Xcode tools (xcrun) on this Mac")
    want = os.environ.get("CLAWCARDS_SIM")
    listing = json.loads(_simctl("list", "devices", "-j").stdout or "{}").get("devices", {})
    devices = [d for ds in listing.values() for d in ds]
    if want:
        devices = [d for d in devices if want in (d["udid"], d["name"])]
    for d in devices:
        if d.get("state") == "Booted" and _simctl("get_app_container", d["udid"], APP_ID).returncode == 0:
            return d["udid"]
    raise FitUnavailable("no booted simulator has ClawCards installed; run `make fit-sim` in the app's repo"
                         + (f" (CLAWCARDS_SIM={want})" if want else ""))


def fit_check(card, png_dir=None, timeout=30):
    """Measure `card` with the app's renderer. Returns the report dict.

    PNGs are copied to `png_dir` if given, and their paths are put in
    `report["snapshots"]`. Raises FitUnavailable if there is no simulator,
    and ValueError if the card is invalid or the app couldn't read it.
    """
    validate_card(card)
    udid = fit_simulator()
    work = Path(tempfile.mkdtemp(prefix="clawcards-fit-"))
    try:
        (work / "card.json").write_text(json.dumps(card))
        launched = _simctl("launch", "--terminate-running-process", udid, APP_ID,
                           "-fitCard", str(work / "card.json"), "-fitOut", str(work))
        if launched.returncode != 0:
            raise FitUnavailable(f"could not launch the app: {launched.stderr.strip()}")
        report_file = work / "report.json"
        deadline = time.monotonic() + timeout
        while not report_file.exists():
            if time.monotonic() > deadline:
                raise FitUnavailable(f"no report from the app after {timeout} s")
            time.sleep(0.2)
        report = json.loads(report_file.read_text())
        if "error" in report:
            raise ValueError(f"the app could not read the card: {report['error']}")
        snaps = []
        if png_dir and (report.get("snapshotError") or len(report.get("snapshots", [])) != 2):
            raise FitUnavailable("the app could not draw the PNGs: "
                                 + (report.get("snapshotError") or "it wrote none"))
        if png_dir:
            Path(png_dir).mkdir(parents=True, exist_ok=True)
            for name in report.get("snapshots", []):
                snaps.append(str(Path(png_dir) / name))
                shutil.copy(work / name, snaps[-1])
        report["snapshots"] = snaps
        return report
    finally:
        shutil.rmtree(work, ignore_errors=True)


def describe_fit(report):
    """The report as short text for a person or an agent."""
    lines = []
    for w in report["widths"]:
        mark = "fits" if w["fits"] else "TOO TALL"
        lines.append(f"{w['width']:g} pt wide: {w['height']:g} of {report['maxHeight']:g} pt, {mark}")
    if "largerText" in report:  # apps from before it was measured don't say
        w = report["largerText"]
        lines.append(f"With larger text: {w['height']:g} of {report['maxHeight']:g} pt, {'fits' if w['fits'] else 'TOO TALL'}")
    narrow = min(report["widths"], key=lambda w: w["width"])
    lines.append(f"Parts at {narrow['width']:g} pt:")
    lines += [f"  {p['height']:>4g} pt  {p['node']}" for p in narrow["parts"]]
    lines += [f"Answered with {a}: {h:g} pt" for a, h in sorted(narrow.get("answered", {}).items())]
    lines += [f"Note: {n}" for n in report.get("notes", [])]
    lines += [f"Snapshot: {p}" for p in report.get("snapshots", [])]
    return "\n".join(lines)

