#!/usr/bin/env python3
"""End-to-end example of how an agent would use cards, without OpenClaw.

Sends an approval card, waits for the owner's tap, accepts it only if it
comes from an owner handle and answers the card this script sent (once),
then updates the same card in place to show the outcome.

  OWNER_HANDLES='+15551234567,me@example.com' card_loop.py --chat 'iMessage;-;+15551234567'
"""
import argparse
import copy
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cardlib  # noqa: E402
from watch_results import latest_rowid  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))


def same_dm(row_chat, wanted_chat):
    """True when both are the same 1:1 chat. The service prefix varies
    (`iMessage;-;` vs `any;-;` on newer macOS); group chats (`;+;`) never match."""
    if ";-;" not in row_chat or ";-;" not in wanted_chat:
        return False
    return row_chat.split(";-;", 1)[1] == wanted_chat.split(";-;", 1)[1]


def outcome_card(card, label, tone):
    """The same card, answered: buttons gone, header badge shows the outcome."""
    done = copy.deepcopy(card)
    done["actions"] = []
    done.pop("expanded", None)
    for node in done["body"]:
        if node.get("type") == "header":
            node["badge"] = {"label": label, "tone": tone}
        if node.get("type") == "callout":
            node["tone"] = "good" if tone == "good" else "neutral"
    done["body"] = [n for n in done["body"] if n.get("type") != "button"]
    done["summary"] = f"{card['summary']}: {label}"
    return done


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--chat", required=True)
    ap.add_argument("--card", default=os.path.join(HERE, "cards", "travel-import.json"))
    ap.add_argument("--timeout", type=float, default=600)
    args = ap.parse_args()
    owners = {h.strip() for h in os.environ.get("OWNER_HANDLES", "").split(",") if h.strip()}
    if not owners:
        raise SystemExit("set OWNER_HANDLES: results from anyone else are ignored")

    card = cardlib.load_json(args.card)
    start = latest_rowid()
    sent = cardlib.send_card(args.chat, card)
    guid = sent.get("messageGuid") or sent.get("guid")
    print(f"sent card {card['id']} guid={guid}; waiting for a tap…", flush=True)

    deadline = time.time() + args.timeout
    while time.time() < deadline:
        for r in cardlib.results_since(start):
            start = max(start, r["rowid"])
            if r["answers_guid"] != guid:
                continue  # answers some other card
            if r["sender"] not in owners or not same_dm(r["chat"], args.chat):
                print(f"ignored result from a non-owner or another chat (row {r['rowid']})")
                continue
            print(json.dumps({"accepted": True, "action": r["action_id"], "values": r["values"]}))
            approved = r["action_id"] == "approve"
            cardlib.send_card(args.chat, outcome_card(
                card, "Approved" if approved else "Declined", "good" if approved else "bad"),
                replace_card_id=card["id"])
            print("card updated in place")
            return
        time.sleep(2)
    print("timed out; the card stays pending")


if __name__ == "__main__":
    main()
