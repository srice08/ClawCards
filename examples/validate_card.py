#!/usr/bin/env python3
"""Check cards before sending: every problem with its path, or ok with the packed size.

  validate_card.py card.json [more.json ...]
  validate_card.py - < card.json

Exits 1 if any card has a problem. Needs no Messages access or balloon id.
How to write cards: docs/cards.md.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cardlib  # noqa: E402


def problems(card):
    """Every problem with `card`, or [] (validate_card stops at five)."""
    if not isinstance(card, dict):
        return ["card: expected a JSON object"]
    try:
        errors = cardlib.schema_errors(card, cardlib.load_schema(card.get("v")))
    except ValueError as e:
        return [str(e)]
    return errors or cardlib.rule_errors(card)


def check(name, text):
    """(ok, report line(s)) for one card's JSON text."""
    try:
        card = json.loads(text)
    except json.JSONDecodeError as e:
        return False, f"{name}: not JSON: {e}"
    errors = problems(card)
    if not errors:
        try:
            url = cardlib.card_url(card)
        except ValueError as e:   # size limits
            errors = [str(e)]
    if errors:
        return False, f"{name}:\n  " + "\n  ".join(errors)
    packing = "compressed" if url.startswith(cardlib.DEFLATE) else "plain"
    return True, f"ok {name}: sent {packing}, {len(url)} of {cardlib.MAX_URL} bytes"


def main(argv):
    if not argv:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    ok = True
    for path in argv:
        if path == "-":
            text = sys.stdin.read()
        else:
            with open(path) as f:
                text = f.read()
        good, report = check("stdin" if path == "-" else path, text)
        print(report)
        ok &= good
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
