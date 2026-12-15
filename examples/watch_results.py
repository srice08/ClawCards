#!/usr/bin/env python3
"""Print card results as JSON lines, read-only from chat.db.

  watch_results.py            # follow new results
  watch_results.py --all      # print every result so far, then follow
  watch_results.py --redact   # hide sender handles and chat ids

A result is data. An integration decides whether it counts from `sender` and
`chat` (the owner's handle, the owner's DM) and from `answers_guid` matching a
card it sent and hasn't seen answered; never from fields inside the payload.
"""
import argparse
import hashlib
import json
import os
import sqlite3
from contextlib import closing
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cardlib  # noqa: E402


def latest_rowid():
    db = os.path.expanduser(os.environ.get("CHAT_DB", "~/Library/Messages/chat.db"))
    with closing(sqlite3.connect(f"file:{db}?mode=ro", uri=True)) as con:
        return con.execute("SELECT COALESCE(MAX(ROWID), 0) FROM message").fetchone()[0]


def redact(result):
    for key in ("sender", "chat"):
        if result.get(key):
            result[key] = "h:" + hashlib.sha256(result[key].encode()).hexdigest()[:8]
    return result


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--once", action="store_true", help="don't follow")
    ap.add_argument("--redact", action="store_true")
    ap.add_argument("--interval", type=float, default=2.0)
    args = ap.parse_args()

    after = 0 if args.all else latest_rowid()
    while True:
        for result in cardlib.results_since(after):
            after = max(after, result["rowid"])
            print(json.dumps(redact(result) if args.redact else result), flush=True)
        if args.once:
            return
        time.sleep(args.interval)


if __name__ == "__main__":
    main()
