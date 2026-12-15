#!/usr/bin/env python3
"""Check that docs/cards.md, the card-writing guide, still matches the code.

- Every JSON block is a valid card, node or result.
- Each reference table lists exactly the schema's fields, types and
  required flags; the value lists match the schema's enums.
- The limits table matches cardlib and renderer.json (the facts the
  ClawCards app owns; the app's own tests check it matches them).
- Every example card is linked; every link, anchor and script path resolves.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "examples"))
import cardlib  # noqa: E402

GUIDE = "docs/cards.md"
FIXED_TABLES = {"Card fields": None, "Action fields": "action", "Result fields": "result"}


def sections(text):
    """{heading: [table rows as lists of cells]} for every heading."""
    out, heading, in_code = {}, None, False
    for line in text.splitlines():
        if line.startswith("```"):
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


def table_errors(heading, rows, expected):
    errors = []
    documented = {}
    for cells in rows:
        if len(cells) < 3:
            errors.append(f"{GUIDE} '{heading}': malformed row {cells}")
            continue
        documented[cells[0].strip("`")] = (cells[1], cells[2] == "yes")
    want = {name: (t, req) for name, t, req in expected}
    for name in want.keys() - documented.keys():
        errors.append(f"{GUIDE} '{heading}': field `{name}` is in the schema but not documented")
    for name in documented.keys() - want.keys():
        errors.append(f"{GUIDE} '{heading}': field `{name}` is documented but not in the schema")
    for name in want.keys() & documented.keys():
        (t, req), (dt, dreq) = want[name], documented[name]
        if t != dt:
            errors.append(f"{GUIDE} '{heading}': `{name}` has type {dt}; the schema says {t}")
        if req != dreq:
            errors.append(f"{GUIDE} '{heading}': `{name}` required should be {'yes' if req else 'blank'}")
    return errors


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
        "Bubble height": pt(facts["bubble"]["maxHeight"]),
        "Bubble width": pt(min(facts["bubble"]["widths"])),
        "Actions in the thread": str(facts["threadActionLimit"]),
        "Newest `minRenderer`": str(renderer),
    }


def json_block_errors(text, schema):
    errors = []
    for n, block in enumerate(re.findall(r"^```json\n(.*?)^```", text, re.S | re.M), 1):
        where = f"{GUIDE} JSON block {n}"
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


def lint(root=ROOT, text=None):
    root = Path(root)
    text = (root / GUIDE).read_text(encoding="utf-8") if text is None else text
    # The newest schema file is the current one (README "Versioning").
    newest = max((root / "schema").glob("card.v*.schema.json"), key=lambda p: int(re.sub(r"\D", "", p.name)))
    schema = cardlib.load_json(newest)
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

    # Value lists against the schema's enums.
    enums = {name: d["enum"] for name, d in defs.items() if "enum" in d}
    values = {c[0].strip("`"): re.findall(r"`([^`]+)`", c[1]) for c in found.get("Values", []) if len(c) >= 2}
    for name in enums.keys() | values.keys():
        if set(enums.get(name, [])) != set(values.get(name, [])):
            errors.append(f"{GUIDE} 'Values': `{name}` lists {values.get(name)}; the schema has {enums.get(name)}")

    # Limits against the code.
    limits = {c[0]: c[1] for c in found.get("Limits", []) if len(c) >= 2}
    for label, value in expected_limits(root, schema).items():
        if limits.get(label) != value:
            errors.append(f"{GUIDE} 'Limits': '{label}' says {limits.get(label)}; the code says {value}")
    for label in limits.keys() - expected_limits(root, schema).keys():
        errors.append(f"{GUIDE} 'Limits': '{label}' isn't checked against the code")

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


def main():
    errors = lint()
    for e in errors:
        print(f"❌ {e}", file=sys.stderr)
    if errors:
        return 1
    print(f"✓ {GUIDE} matches the schema and code")
    return 0


if __name__ == "__main__":
    sys.exit(main())
