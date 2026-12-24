---
name: ship-it
description: Take a ClawCards (public repo) change from edit to a ready PR with evidence. Use when implementing any change here: the card format, the OpenClaw plugin, the card-writing skill, the Python examples, docs or CI.
---

# Ship it

This is the public repo. The app lives in ClawCards-iOS and owns the
renderer. Cards and wiring for one deployment belong in that deployment.
`docs/plugin-plan.md` has the plan and what's done.

1. **State acceptance criteria** before editing: commands to run or behavior
   to observe.
2. **Make the minimal complete change** in a worktree from `origin/main`.
   Keep `README.md` and `docs/plugin-plan.md` in step when behavior or
   status changes.
   - **The card format is shared** with ClawCards-iOS: `schema/`,
     `examples/cards/`, `examples/tests/fixtures/`, `docs/cards.md` and the
     scripts in `examples/` must stay identical in both repos, and `renderer.json` must say what the app's Swift says.
     Change them in both repos together (`scripts/check-app-sync.py`).
   - **The golden fixtures are frozen** (`CONTRIBUTING.md`): never edit them.
   - **Python is the reference**: `src/card.ts` must write the same wire
     JSON as `examples/cardlib.py` (plain URLs byte for byte; compressed
     ones decode to the same JSON, since zlib builds differ). Change both
     together.
   - Don't change the wire media type `application/vnd.lobster.card+deflate`.
   - Everything stays synthetic: no real handles, chat ids, message text,
     `chat.db` rows, or the app's Team ID.
3. **Catch up:** `git fetch origin && git rebase origin/main`.
4. **Check:** `npm ci` once, then `bash scripts/check.sh`. Fix every `FAIL`.
   Read the counts and the `SUMMARY` line: a check that ran nothing didn't
   pass. `app sync` SKIPs without a ClawCards-iOS checkout beside this repo
   (or `CLAWCARDS_IOS`); when the change touches the shared format, run it
   where it doesn't skip.
   **Prove the proof:** show a bug fix's new test failing without the fix
   (run the new tests against the old source in a throwaway worktree), and
   give any new check a test that makes it fail on purpose.
   If `npm install` rewrote `package-lock.json` to a private mirror, put the
   hosts back to `https://registry.npmjs.org/` (the lockfile check fails
   until you do); never commit a private hostname.
5. **Exercise it** where reachable: the plugin through its tests' fake
   gateway and fake `imsg`; the built entry (`check.sh` loads it). Sending a
   real card or reading a real `chat.db` needs the owner's approval every
   time: never do it unasked. If a change needs it, say so in the PR. A test
   with a person holding the phone goes through the `phone-test` skill, where
   one yes covers the plan it shows.
6. **Review:** run `/code-review` on the diff and fix what it finds, each
   fix with a test.
7. **Never print** handles, chat ids, message text or the Team ID: not in
   output, PR text or screenshots.
   **Keep the owner's deployment out of the repo** as well: this repo is
   public, and commits, PR text and its edit history stay public. Don't name
   the machines, hostnames, hardware, private repos' files, or what happened
   on a live run (row numbers, times, which card). Say "a live gateway" or
   "a deployment", and describe the behavior, not the setup. Re-read the PR
   text for this before `gh pr create`.
8. **Open the PR** (`gh pr create --base main`) ending with this block, one
   row per criterion:

   ```
   ## Evidence
   | Criterion | Proof (command or action) | Result |
   |---|---|---|
   Not verified: <what and why, or "none">
   ```

9. **Run CI, locally:** GitHub Actions has no minutes, so
   `bash scripts/ci-local.sh --post` is CI. Run it after every push: it
   checks the pushed commit in a clean checkout with its own `npm ci`, and
   posts the result as the `ci/local` status. Put its SUMMARY in the
   Evidence table, confirm with `gh pr checks <n>`, and fix failures on the
   same branch. Never merge; the owner merges.
   - **After a merge**, run `bash scripts/ci-local.sh --post origin/main`:
     nothing else checks `main`.
   - **Never run it on an outside contributor's pull request.** It runs the
     commit's code on this Mac with the owner's logins. Read the diff and
     ask the owner first.
