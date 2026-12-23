#!/usr/bin/env python3
"""Check that docs/cards.md, the card-writing guide, and the plugin's
card-writing skill (skills/clawcards/SKILL.md) still match the code.

- Every JSON block is a valid card, node or result.
- Each reference table lists exactly the schema's fields, types and
  required flags; the value lists match the schema's enums.
- The limits table matches cardlib and renderer.json (the facts the
  ClawCards app owns; the app's own tests check it matches them).
- Every example card is linked; every link, anchor and script path resolves.

The skill gets the same checks in its own compact form, plus what OpenClaw
and the plugin need: its frontmatter, the manifest entry, the tool names and
the wording of an answer. It runs where there is a plugin manifest.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "examples"))
import cardlib  # noqa: E402

GUIDE = "docs/cards.md"
SKILL = "skills/clawcards/SKILL.md"
# The skill is read whole on every use: keep it a cheap read (OpenClaw's own cap is 256 KiB).
MAX_SKILL_BYTES = 32 * 1024
FIXED_TABLES = {"Card fields": None, "Action fields": "action", "Result fields": "result"}


def sections(text):
    """{heading: [table rows as lists of cells]} for every heading."""
    out, heading, in_code = {}, None, False
    for line in text.splitlines():
        if line.lstrip().startswith("```"):
            in_code = not in_code
        elif in_code:
            continue
        elif m := re.match(r"#{1,6} (.+)", line):
            heading = m.group(1).strip()
            out.setdefault(heading, [])
        elif heading and line.startswith("|"):
            cells = [c.strip() for c in line.strip().strip("|").split("|")]
            if not all(re.fullmatch(r":?-+:?", c) for c in cells):
                out[heading].append(cells)
    # Drop each table's header row.
    return {h: rows[1:] for h, rows in out.items()}


def slug(heading):
    return re.sub(r"[^\w\- ]", "", heading.lower()).replace(" ", "-")


def type_name(prop, defs):
    if "$ref" in prop:
        name = prop["$ref"].split("/")[-1]
        return f"`{name}`" if "enum" in defs.get(name, {}) else name
    if "const" in prop:
        return f"`{json.dumps(prop['const'])}`"
    t = prop.get("type")
    if t == "array":
        return f"[{type_name(prop['items'], defs)}]"
    if t in ("integer", "number") and "minimum" in prop and "maximum" in prop:
        return f"{t} {prop['minimum']}–{prop['maximum']}"
    return t


def schema_fields(obj, defs, prefix="", skip=()):
    """[(field, type, required)] for an object schema, nested objects as a.b and items[].c."""
    rows = []
    required = set(obj.get("required", []))
    for key, prop in obj.get("properties", {}).items():
        if key in skip:
            continue
        name = prefix + key
        rows.append((name, type_name(prop, defs), key in required))
        if prop.get("type") == "object":
            rows += schema_fields(prop, defs, name + ".")
            if isinstance(prop.get("additionalProperties"), dict):
                rows.append((name + ".*", type_name(prop["additionalProperties"], defs), False))
        items = prop.get("items", {})
        if prop.get("type") == "array" and items.get("type") == "object":
            rows += schema_fields(items, defs, name + "[].")
    return rows


def table_errors(heading, rows, expected, doc=GUIDE):
    errors = []
    documented = {}
    for cells in rows:
        if len(cells) < 3:
            errors.append(f"{doc} '{heading}': malformed row {cells}")
            continue
        documented[cells[0].strip("`")] = (cells[1], cells[2] == "yes")
    want = {name: (t, req) for name, t, req in expected}
    errors += field_errors(f"{doc} '{heading}'", {n: r for n, (_, r) in documented.items()},
                           {n: r for n, _, r in expected})
    for name in want.keys() & documented.keys():
        (t, req), (dt, dreq) = want[name], documented[name]
        if t != dt:
            errors.append(f"{doc} '{heading}': `{name}` has type {dt}; the schema says {t}")
        if req != dreq:
            errors.append(f"{doc} '{heading}': `{name}` required should be {'yes' if req else 'blank'}")
    return errors


def field_errors(where, documented, want):
    """Missing and invented fields, from {field: required} maps."""
    return ([f"{where}: field `{n}` is in the schema but not documented" for n in sorted(want.keys() - documented.keys())]
            + [f"{where}: field `{n}` is documented but not in the schema" for n in sorted(documented.keys() - want.keys())])


def renderer_facts(root):
    return json.loads((root / "renderer.json").read_text(encoding="utf-8"))


def pt(value):
    return f"{value:g} pt"


def expected_limits(root, schema):
    facts = renderer_facts(root)
    renderer = facts["rendererVersion"]
    if renderer != schema["properties"]["minRenderer"]["maximum"]:
        raise ValueError("renderer.json rendererVersion and the schema's minRenderer maximum differ")
    return {
        "Card JSON": f"{cardlib.MAX_CARD_JSON // 1024} KB",
        "Compressed above": f"{cardlib.COMPRESS_ABOVE // 1024} KB",
        "Packed URL": f"{cardlib.MAX_URL // 1024} KB",
        "Packed answer": f"{cardlib.MAX_ANSWER_URL:,} characters",
        "Bubble height": pt(facts["bubble"]["maxHeight"]),
        "Bubble width": pt(min(facts["bubble"]["widths"])),
        "Actions in the thread": str(facts["threadActionLimit"]),
        "Newest `minRenderer`": str(renderer),
    }


def json_block_errors(text, schema, doc=GUIDE):
    errors = []
    for n, block in enumerate(re.findall(r"^ *```json\n(.*?)^ *```", text, re.S | re.M), 1):
        where = f"{doc} JSON block {n}"
        try:
            value = json.loads(block)
        except json.JSONDecodeError as e:
            errors.append(f"{where}: not JSON: {e}")
            continue
        if isinstance(value, dict) and "v" in value:
            try:
                cardlib.card_url(value)   # schema, rules and size limits
            except ValueError as e:
                errors.append(f"{where} ({value.get('id')}): {e}")
            continue
        if isinstance(value, dict) and "type" in value:
            target, path = "#/$defs/node", "node"
        elif isinstance(value, dict) and "actionId" in value:
            target, path = "#/$defs/result", "result"
        else:
            errors.append(f"{where}: not a card, node or result, so nothing checks it")
            continue
        errors += [f"{where}: {e}" for e in cardlib.schema_errors(value, {"$ref": target}, schema, path)]
    return errors


def value_and_limit_errors(root, schema, found, doc):
    """The value lists against the schema's enums, the limits against the code."""
    errors = []
    enums = {name: d["enum"] for name, d in schema["$defs"].items() if "enum" in d}
    values = {c[0].strip("`"): re.findall(r"`([^`]+)`", c[1]) for c in found.get("Values", []) if len(c) >= 2}
    for name in enums.keys() | values.keys():
        if set(enums.get(name, [])) != set(values.get(name, [])):
            errors.append(f"{doc} 'Values': `{name}` lists {values.get(name)}; the schema has {enums.get(name)}")
    limits = {c[0]: c[1] for c in found.get("Limits", []) if len(c) >= 2}
    expected = expected_limits(root, schema)
    for label, value in expected.items():
        if limits.get(label) != value:
            errors.append(f"{doc} 'Limits': '{label}' says {limits.get(label)}; the code says {value}")
    for label in limits.keys() - expected.keys():
        errors.append(f"{doc} 'Limits': '{label}' isn't checked against the code")
    return errors


def newest_schema(root):
    # The newest schema file is the current one (README "Versioning").
    newest = max((root / "schema").glob("card.v*.schema.json"), key=lambda p: int(re.sub(r"\D", "", p.name)))
    return cardlib.load_json(newest)


def lint(root=ROOT, text=None):
    root = Path(root)
    text = (root / GUIDE).read_text(encoding="utf-8") if text is None else text
    schema = newest_schema(root)
    defs = schema["$defs"]
    found = sections(text)
    errors = []

    # Reference tables against the schema.
    for heading, def_name in FIXED_TABLES.items():
        if heading not in found:
            errors.append(f"{GUIDE}: missing section '{heading}'")
            continue
        obj = schema if def_name is None else defs[def_name]
        errors += table_errors(heading, found[heading], schema_fields(obj, defs))
    node_types = defs["node"]["properties"]["type"]["enum"]
    documented_nodes = {h.strip("`") for h in found if re.fullmatch(r"`[a-z]+`", h)}
    for t in node_types:
        if f"`{t}`" not in found:
            errors.append(f"{GUIDE}: node `{t}` has no section")
        else:
            errors += table_errors(f"`{t}`", found[f"`{t}`"], schema_fields(defs[f"node.{t}"], defs, skip=("type",)))
    for t in sorted(documented_nodes - set(node_types)):
        errors.append(f"{GUIDE}: section `{t}` is not a node type in the schema")

    errors += value_and_limit_errors(root, schema, found, GUIDE)

    errors += json_block_errors(text, schema)

    # Examples, links, anchors and scripts.
    links = re.findall(r"\]\(([^)\s]+)\)", text)
    anchors = {slug(h) for h in found}
    for link in links:
        if "://" in link:
            continue
        path, _, anchor = link.partition("#")
        if path and not (root / "docs" / path).resolve().exists():
            errors.append(f"{GUIDE}: broken link {link}")
        if anchor and not path and anchor not in anchors:
            errors.append(f"{GUIDE}: no heading for #{anchor}")
    linked = {(root / "docs" / l).resolve() for l in links if "://" not in l and not l.startswith("#")}
    for card in sorted((root / "examples" / "cards").glob("*.json")):
        if card.resolve() not in linked:
            errors.append(f"{GUIDE} 'Examples': {card.relative_to(root)} isn't listed")
    for script in sorted(set(re.findall(r"\bexamples/[\w-]+\.py\b", text))):
        if not (root / script).is_file():
            errors.append(f"{GUIDE}: {script} doesn't exist")

    # The schemes a local action may open: renderer.json, Python sender and guide agree.
    app = set(renderer_facts(root)["openableSchemes"])
    python = {s.rstrip(":") for s in cardlib.LOCAL_SCHEMES}
    if app != python:
        errors.append(f"renderer.json openableSchemes {sorted(app)} and cardlib.LOCAL_SCHEMES {sorted(python)} differ")
    url_row = next((c for c in found.get("Action fields", []) if c[0] == "`url`"), [""] * 4)
    if set(re.findall(r"`(\w+):`", url_row[-1])) != app:
        errors.append(f"{GUIDE} 'Action fields': the `url` note should list {', '.join(f'`{s}:`' for s in sorted(app))}")
    return errors


def frontmatter(text):
    """{key: raw value} of a SKILL.md's frontmatter, one key per line; None if there's none."""
    m = re.match(r"---\n(.*?)\n---\n", text, re.S)
    if not m:
        return None
    return dict(re.match(r"([\w-]+): ?(.*)", line).groups() for line in m.group(1).splitlines()
                if re.match(r"[\w-]+:", line))


def skill_fields(cell):
    """{field: required} from a catalog cell: `title`, `subtitle?`, ..."""
    return {name.rstrip("?"): not name.endswith("?") for name in re.findall(r"`([^`]+)`", cell)}


def lint_skill(root=ROOT, text=None, manifest=None):
    root = Path(root)
    path = root / SKILL
    if text is None:
        if not path.is_file():
            return [f"{SKILL}: missing"]
        text = path.read_text(encoding="utf-8")
    if manifest is None:
        manifest = json.loads((root / "openclaw.plugin.json").read_text(encoding="utf-8"))
    schema = newest_schema(root)
    defs = schema["$defs"]
    errors = []

    # What OpenClaw reads (docs: tools/creating-skills): name, a one-line description, metadata.openclaw.
    front = frontmatter(text)
    if front is None:
        errors.append(f"{SKILL}: no frontmatter")
        front = {}
    if front.get("name") != path.parent.name:
        errors.append(f"{SKILL}: name should be {path.parent.name!r}, the folder's name")
    try:
        description = json.loads(front.get("description", ""))
    except json.JSONDecodeError:
        description = None
    if not isinstance(description, str) or not 0 < len(description) < 160:
        errors.append(f"{SKILL}: description should be one quoted line under 160 characters")
    try:
        metadata = json.loads(front.get("metadata", ""))
        if not isinstance(metadata.get("openclaw"), dict):
            raise ValueError
    except (json.JSONDecodeError, ValueError, AttributeError):
        errors.append(f"{SKILL}: metadata should be one line of JSON with an openclaw object")
    size = len(text.encode())
    if size > MAX_SKILL_BYTES:
        errors.append(f"{SKILL}: {size} bytes; keep it under {MAX_SKILL_BYTES}, it's read whole")

    # The plugin ships it.
    skill_dirs = {Path(d).as_posix().removeprefix("./") for d in manifest.get("skills", [])}
    if path.parent.parent.relative_to(root).as_posix() not in skill_dirs:
        errors.append(f"openclaw.plugin.json: 'skills' should list ./{path.parent.parent.relative_to(root).as_posix()}")
    package = json.loads((root / "package.json").read_text(encoding="utf-8"))
    if "skills" not in package.get("files", []):
        errors.append("package.json: 'files' should include skills")

    # It names exactly the tools the plugin has, and quotes an answer as the plugin writes it.
    tools = set(manifest.get("contracts", {}).get("tools", []))
    named = set(re.findall(r"\bclawcards_\w+", text))
    errors += [f"{SKILL}: never mentions the tool {t}" for t in sorted(tools - named)]
    errors += [f"{SKILL}: mentions {t}, which the plugin doesn't have" for t in sorted(named - tools)]
    answers = (root / "src" / "answers.ts").read_text(encoding="utf-8")
    notices = (root / "src" / "after-reply.ts").read_text(encoding="utf-8")
    quoted = re.findall(r"`(\[ClawCards\][^`]+)`", text)
    if not quoted:
        errors.append(f"{SKILL}: should quote how an answer starts (`[ClawCards] ...`)")
    for q in quoted:
        if q.rstrip(" .…") != "[ClawCards]" and q not in answers and q not in notices:
            errors.append(f"{SKILL}: quotes {q!r}, which neither src/answers.ts nor src/after-reply.ts writes")
    # The sample answer's fields are the ones answerText() writes.
    facts = re.search(r"const facts = \{(.*?)\n  \};", answers, re.S)
    written = set(re.findall(r"(\w+): ", facts.group(1))) if facts else set()
    sample = next((b for b in re.findall(r"^ *```text\n(.*?)^ *```", text, re.S | re.M) if "[ClawCards]" in b), "")
    shown = set(re.findall(r'"(\w+)":', sample))
    if not written:
        errors.append("src/answers.ts: can't find answerText()'s facts, so the skill's sample answer isn't checked")
    elif shown != written:
        errors.append(f"{SKILL}: the sample answer shows {sorted(shown)}; src/answers.ts writes {sorted(written)}")

    # The agent has the tools, not this repo's scripts and docs.
    for ref in sorted(set(re.findall(r"\b(?:examples|docs|scripts)/[\w./-]+|\b\w+\.py\b", text))):
        errors.append(f"{SKILL}: refers to {ref}, which an agent using the plugin doesn't have")

    # The catalog against the schema.
    found = sections(text)
    catalog = {c[0].strip("`"): skill_fields(c[1]) for c in found.get("Components", []) if len(c) >= 2}
    node_types = defs["node"]["properties"]["type"]["enum"]
    for t in node_types:
        if t not in catalog:
            errors.append(f"{SKILL} 'Components': node `{t}` is missing")
            continue
        want = {n: r for n, _, r in schema_fields(defs[f"node.{t}"], defs, skip=("type",))}
        errors += field_errors(f"{SKILL} 'Components' `{t}`", catalog[t], want)
        errors += [f"{SKILL} 'Components' `{t}`: `{n}` should be {'required' if want[n] else 'marked ?'}"
                   for n in sorted(want.keys() & catalog[t].keys()) if want[n] != catalog[t][n]]
    errors += [f"{SKILL} 'Components': `{t}` is not a node type in the schema" for t in sorted(catalog.keys() - set(node_types))]
    objects = {c[0]: skill_fields(c[1]) for c in found.get("Card and action fields", []) if len(c) >= 2}
    for name, obj in (("card", schema), ("action", defs["action"])):
        if name not in objects:
            errors.append(f"{SKILL} 'Card and action fields': no {name} row")
            continue
        want = {n: r for n, _, r in schema_fields(obj, defs) if "." not in n}
        errors += field_errors(f"{SKILL} 'Card and action fields' {name}", objects[name], want)
        errors += [f"{SKILL} 'Card and action fields' {name}: `{n}` should be {'required' if want[n] else 'marked ?'}"
                   for n in sorted(want.keys() & objects[name].keys()) if want[n] != objects[name][n]]

    errors += value_and_limit_errors(root, schema, found, SKILL)
    errors += json_block_errors(text, schema, SKILL)
    return errors


def main():
    plugin = (ROOT / "openclaw.plugin.json").is_file()
    errors = lint() + (lint_skill() if plugin else [])
    for e in errors:
        print(f"❌ {e}", file=sys.stderr)
    if errors:
        return 1
    print(f"✓ {GUIDE}{' and ' + SKILL if plugin else ''} match the schema and code")
    return 0


if __name__ == "__main__":
    sys.exit(main())

