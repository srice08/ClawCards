#!/usr/bin/env python3
"""End-to-end example of how an agent would use cards, without OpenClaw.

Sends an approval card, waits for the owner's tap, accepts it only if it
comes from an owner handle, answers the card this script sent (once) and was
sent before the card's `exp`, then updates the same card in place to show the
outcome.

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


def without_actions(nodes):
    """`nodes` with no buttons, and no row that can be tapped."""
    kept = []
    for node in nodes:
        if node.get("type") == "button":
            continue
        node = {k: v for k, v in node.items() if not (node.get("type") == "row" and k == "action")}
        if "children" in node:
            node["children"] = without_actions(node["children"])
        if "tabs" in node:
            node["tabs"] = [{**t, "children": without_actions(t["children"])} for t in node["tabs"]]
        kept.append(node)
    return kept


def outcome_card(card, label, tone):
    """The same card, answered: buttons gone, header badge shows the outcome.

    `summary` stays: Messages keeps the first one as the bubble's label.
    """
    done = copy.deepcopy(card)
    done["actions"] = []
    done.pop("expanded", None)
    for node in done["body"]:
        if node.get("type") == "header":
            node["badge"] = {"label": label, "tone": tone}
        if node.get("type") == "callout":
            node["tone"] = "good" if tone == "good" else "neutral"
    done["body"] = without_actions(done["body"])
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
            # By when it was sent, not when it's read here. Their phone shows the
            # card as answered, so say on it that the answer came too late.
            late = "exp" in card and r["sent_at"] > card["exp"]
            print(json.dumps({"accepted": not late, "action": r["action_id"], "values": r["values"]}))
            approved = r["action_id"] == "approve"
            label, tone = ("Expired", "bad") if late else ("Approved", "good") if approved else ("Declined", "bad")
            cardlib.send_card(args.chat, outcome_card(card, label, tone), replace_card_id=card["id"])
            print("card updated in place")
            return
        time.sleep(2)
    print("timed out; the card stays pending")


if __name__ == "__main__":
    main()
