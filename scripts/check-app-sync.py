#!/usr/bin/env python3
"""Check that this repo's copy of the card format matches the app's.

The ClawCards app repo (ClawCards-iOS) owns the renderer; this repo carries
the parts other code needs. They must agree:

- schema/, examples/cards/, the wire fixtures under examples/tests/fixtures/,
  the card guide (docs/cards.md) and the example scripts are byte-identical in
  both repos;
- renderer.json states what the app's Swift code says (renderer version,
  bubble widths and height, actions in the thread, openable URL schemes).

  scripts/check-app-sync.py [path to ClawCards-iOS]

The app repo is found from the argument, else $CLAWCARDS_IOS, else a
ClawCards-iOS folder next to this repo. Without one the check prints SKIP and
exits 0: CI has no copy of the app, so this runs on a machine that does.
"""
import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SHARED = ["schema", "examples/cards", "examples/tests/fixtures", "docs/cards.md", "examples/cardlib.py", "examples/card_loop.py",
          "examples/check_fit.py", "examples/send_card.py", "examples/validate_card.py", "examples/watch_results.py"]


def find_app(argv):
    for candidate in (argv[1] if len(argv) > 1 else None, os.environ.get("CLAWCARDS_IOS"),
                      str(ROOT.parent / "ClawCards-iOS")):
        if candidate and (Path(candidate) / "Shared").is_dir():
            return Path(candidate)
    return None


def files(root, rel):
    base = root / rel
    if base.is_file():
        return {rel: base.read_bytes()}
    if not base.is_dir():
        return {}
    return {str(p.relative_to(root)): p.read_bytes() for p in sorted(base.rglob("*"))
            if p.is_file() and "__pycache__" not in p.parts and not p.name.startswith(".")}


def swift(app, path, pattern):
    text = (app / path).read_text(encoding="utf-8")
    m = re.search(pattern, text)
    if not m:
        raise ValueError(f"{path}: can't find {pattern!r}; update scripts/check-app-sync.py")
    return m.group(1)


def problems(root, app):
    out = []
    for rel in SHARED:
        ours, theirs = files(root, rel), files(app, rel)
        for name in sorted(set(ours) | set(theirs)):
            if name not in theirs:
                out.append(f"{name}: only in this repo")
            elif name not in ours:
                out.append(f"{name}: only in the app repo")
            elif ours[name] != theirs[name]:
                out.append(f"{name}: differs from the app repo")

    facts = json.loads((root / "renderer.json").read_text(encoding="utf-8"))
    app_facts = {
        "rendererVersion": int(swift(app, "Shared/Card.swift", r"let rendererVersion = (\d+)")),
        "bubble.widths": [float(w) for w in swift(
            app, "Tests/BubbleSizeTests.swift", r"static let widths: \[CGFloat\] = \[([^\]]+)\]").split(",")],
        "bubble.maxHeight": float(swift(app, "Tests/BubbleSizeTests.swift", r"static let maxHeight: CGFloat = (\d+)")),
        "threadActionLimit": int(swift(app, "Shared/CardRules.swift", r"static let threadBarLimit = (\d+)")),
        "openableSchemes": sorted(re.findall(r'"(\w+)"', swift(
            app, "Shared/CardRules.swift", r"static let openableSchemes: Set<String> = \[([^\]]+)\]"))),
    }
    ours = {
        "rendererVersion": facts["rendererVersion"],
        "bubble.widths": [float(w) for w in facts["bubble"]["widths"]],
        "bubble.maxHeight": float(facts["bubble"]["maxHeight"]),
        "threadActionLimit": facts["threadActionLimit"],
        "openableSchemes": sorted(facts["openableSchemes"]),
    }
    for key, value in app_facts.items():
        if ours[key] != value:
            out.append(f"renderer.json {key} is {ours[key]}; the app says {value}")
    return out


def main(argv):
    app = find_app(argv)
    if not app:
        print("SKIP app sync: no ClawCards-iOS checkout (pass its path or set CLAWCARDS_IOS)")
        return 0
    found = problems(ROOT, app)
    for p in found:
        print(f"FAIL {p}")
    if found:
        return 1
    shared = sum(len(files(ROOT, rel)) for rel in SHARED)
    print(f"ok app sync: {shared} shared files identical, renderer.json matches the app")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
