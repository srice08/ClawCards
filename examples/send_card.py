#!/usr/bin/env python3
"""Send a card, or update a sent card in place.

  send_card.py --chat 'iMessage;-;<handle>' cards/approval.json
  send_card.py --chat ... cards/status-printing.json --replace demo-status
  send_card.py --chat ... cards/approval.json --dry-run # print the imsg command only

Only the card is sent, never a separate text: the card's own `summary` is
its text fallback (README "Mac Messages").

Before sending, the card's layout is measured in a simulator if one has the
app (`check_fit.py`, `make fit-sim`). A card taller than the bubble is
refused unless --allow-overflow; with no simulator the check is skipped.
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cardlib  # noqa: E402


def check_layout(card, allow_overflow=False, fit=cardlib.fit_check):
    """Measure the card; refuse one that overflows the bubble. Returns a note."""
    try:
        report = fit(card)
    except cardlib.FitUnavailable as e:
        return f"layout not checked: {e}"
    if not report["fits"] and not allow_overflow:
        raise SystemExit("card is taller than the bubble; fix it or pass --allow-overflow\n"
                         + cardlib.describe_fit(report))
    return "layout: " + ("fits" if report["fits"] else "overflows (allowed)")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("card")
    ap.add_argument("--chat", required=True)
    ap.add_argument("--replace", metavar="CARD_ID", help="update this sent card in place")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--no-fit", action="store_true", help="skip the layout check")
    ap.add_argument("--allow-overflow", action="store_true", help="send even if taller than the bubble")
    args = ap.parse_args()

    card = cardlib.load_json(args.card)
    if not args.no_fit:
        print(check_layout(card, args.allow_overflow), file=sys.stderr)
    result = cardlib.send_card(args.chat, card, args.replace, args.dry_run)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
