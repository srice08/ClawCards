#!/usr/bin/env python3
"""Check how a card lays out in the iMessage bubble, with the app's renderer.

  check_fit.py cards/travel-import.json               # heights, parts, notes
  check_fit.py cards/travel-import.json --png out/    # plus light and dark PNGs
  check_fit.py cards/*.json --json                    # the raw reports

Needs a booted iOS simulator with ClawCards installed (`make fit-sim` in the
app's repo, which isn't public yet).
Exits 1 if a card is taller than the bubble or cuts off text (an action
label, a header title or subtitle, a kv key or value), 2 if it couldn't be checked.
How to write cards: docs/cards.md ("Checking the layout").
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cardlib  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cards", nargs="+")
    ap.add_argument("--png", metavar="DIR", help="write <id>-light.png and <id>-dark.png here")
    ap.add_argument("--json", action="store_true", help="print the reports as JSON")
    args = ap.parse_args()

    status, reports = 0, []
    for path in args.cards:
        try:
            report = cardlib.fit_check(cardlib.load_json(path), png_dir=args.png)
        except (cardlib.FitUnavailable, ValueError) as e:
            print(f"{path}: not checked: {e}", file=sys.stderr)
            status = 2
            continue
        report["file"] = path
        reports.append(report)
        if not report["fits"] or report.get("clipped"):
            status = max(status, 1)
        if not args.json:
            print(f"== {path}\n{cardlib.describe_fit(report)}\n")
    if args.json:
        print(json.dumps(reports, indent=2))
    sys.exit(status)


if __name__ == "__main__":
    main()
