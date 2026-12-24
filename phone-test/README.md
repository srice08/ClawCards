# Testing on a real iPhone

Automated tests can't show what a card looks like in someone's Messages, or
that a tap comes back. This tool runs that test with a person holding the
phone: it sends a card, says what to do, reads the answer, checks it, and ends
with a report. A coding agent usually drives it (`.claude/skills/phone-test/`),
but it's a plain script you can run yourself.

It sends straight from a Mac with `imsg`. It tests the app and the card
format, not an OpenClaw gateway or an agent.

## What you need

**The person with the iPhone** needs only the ClawCards app, and to have agreed
to get test cards.

**The Mac that sends** needs:

| Need | Why |
|---|---|
| To be signed in to Messages, with a conversation with that iPhone already in it | `imsg` sends cards only to a conversation that exists. Send one ordinary message first. |
| [openclaw/imsg](https://github.com/openclaw/imsg) 0.22.0 or later, connected with `imsg launch` | It sends the cards. |
| **System Integrity Protection (SIP) turned off** | `imsg launch` can't connect to Messages while it's on. |
| Full Disk Access for the app you run this in | To read the answers. |
| The ClawCards app's Apple Team ID | Cards are addressed by it. If you're in the beta and don't have it, [open an issue](https://github.com/srice08/ClawCards/issues). |
| Python 3.9 or later | macOS's own `python3` will do. |

**Think before you turn SIP off.** It stops software, even with your password,
from changing protected parts of macOS. Turning it off makes the whole Mac less
protected, not only Messages, and takes a restart into Recovery. Read
[imsg's page on it](https://github.com/openclaw/imsg/blob/main/docs/advanced-imcore.md)
first, and don't do it on a Mac you can't afford to expose or don't own. This
tool never changes it.

**Rather not?** Then you can still test: someone whose Mac is set up adds your
phone to their settings and sends the cards to you.

## Set up once

```bash
python3 phone-test/phone_test.py init
```

It makes `~/.clawcards/phone-test/settings.json`. If OpenClaw is set up on this
Mac with the ClawCards plugin, the Team ID and any unusual paths are copied from
its config. Fill in the rest **by hand**:

```json
{
  "teamId": "ABCDE12345",
  "phones": {"robin": "+15551234567"},
  "imsg": "",
  "chatDb": ""
}
```

`phones` are the only ones a test can go to. Name each with a nickname: that's
what gets printed, never the number. Leave `imsg` and `chatDb` empty unless
they're somewhere unusual. The file is in your home folder, not the repo, so it
can't be committed.

If the only phone your OpenClaw agent takes iMessages from is the one to test,
`init --phone robin` copies that number too. It never picks one of several:
people who may message an agent haven't thereby agreed to get test cards.

```bash
python3 phone-test/phone_test.py check
```

It sends nothing, and says what's missing and how to fix it. It can't check the
phone: a run's first card does that.

## A run

```bash
python3 phone-test/phone_test.py plan --phone robin --about "app 0.0.12"
```

The plan says which phone, which checks, and at most how many cards. **Nothing
is sent until someone approves it** and the run is started with its code:

```bash
python3 phone-test/phone_test.py start <code>
```

Then, until the report appears:

1. Tell the person what the `TELL` line says.
2. `wait` for their answer. It returns after a minute either way; run it again
   if it says `WAITING`.
3. `next` sends the next card, or ends the run and prints the report.

If the person can't answer on the card (it's blank, say), write down what they
tell you: `record fail "the card is blank"`. The report marks it as said in
chat. `record note "…"` adds a remark without deciding anything.

| Command | |
|---|---|
| `list` | The checks there are. `plan --only link expired` picks some. |
| `retry` | The current check again, from its start, as a new card. |
| `skip "why"` | Leaves a check out. |
| `status` | Where the run stands, and what to say now. |
| `stop` | Ends the run. It sends nothing. |
| `report` | The latest report. They're kept in `~/.clawcards/phone-test/reports/`. |

A report has no nickname, number or message id in it, but it does quote what
the person wrote. Read it before you post it.

## What one approval covers

One yes covers one run, as its plan describes it:

- **One phone**, from the settings. No option sends anywhere else, and a run
  stops if the settings change under it.
- **The checks listed**, as they were when the plan was made.
- **A most number of cards.** Each one counts, also one that failed, since it may
  have arrived.
- **Two hours**, or until `stop`.
- **Reading** only answers to ClawCards cards that arrive during the run.

The first card asks "Ready to test?". Nothing else is sent unless the person
with the phone taps Start. Anything the plan doesn't say needs a new plan and
a new yes.

These rules stop mistakes. They can't stop a program that ignores this script
and calls `imsg` itself, so keep your agent's own permission prompts on.

## If an OpenClaw gateway runs on the same Mac

A test tap can't approve anything there: the ClawCards plugin counts only taps
on cards it sent. Newer than 0.1.0-beta.12, it also keeps taps on test cards
from the agent. With an older plugin, or none, an agent that takes messages
from the same phone gets each tap as a blank message, and it may reply to every
one. So `plan` stops and says so. Update the plugin first, or accept that; then
use `plan --with-gateway`, and the plan says it too, for whoever approves it.

**Don't stop the gateway for the test instead.** When it starts again it goes
back over the messages it missed, up to two hours of them, and answers the
blank ones then.

It looks for a gateway on this Mac only. If one elsewhere uses the same
Messages account, the same applies.

## If the Mac is somewhere else

Everything the tool keeps is on the Mac with Messages, and no command runs
longer than you let it, so ssh works by putting it in front:

```bash
ssh my-mac 'cd ClawCards && python3 phone-test/phone_test.py check'
```

That Mac also has to give ssh access to Messages' database: System Settings >
General > Sharing > Remote Login > Allow full disk access for remote users.

## When something goes wrong

| What you see | Try |
|---|---|
| A card is blank or gray on the phone | Force-quit Messages on the iPhone, open it again, then `retry`. It's common right after the app updates. |
| Only text shows, no card | The iPhone has no ClawCards app, or the Team ID in the settings isn't that app's. |
| `imsg refused to send` | `check`; and make sure the conversation exists. |
| They tapped, and it still says `WAITING` | The phone may send from another address than the one in the settings. The report says so if that happened: put that address in the settings, by hand. |

Not tried yet: a Mac and an iPhone that share one Apple ID.

## Adding a check

Each is a file in `scenarios/`, in the order of their numbers. A step sends a
[card](../docs/cards.md) and says what should come back:

```json
{
  "title": "A link button opens the page",
  "steps": [
    {
      "card": {"summary": "…", "body": [], "actions": []},
      "tell": "What the person should do, and what they should see.",
      "pass": "opened"
    }
  ]
}
```

| Field | |
|---|---|
| `card` | The card without `v`, `minRenderer`, `id`, `footer` or `exp`: those are filled in. |
| `tell` | Read out to the person. Say what they should see, so they can tell if it's wrong. |
| `pass` | The id of the button that means it went well. Any other that answers is a fail. |
| `values` | What the inputs have to come back as. |
| `expires` | Instead of `pass`: the card expires after so many seconds, and passes if no answer comes. |
| `replace` | `true` updates the step before's card in place. Give its buttons new ids. |
| `after` | Said once it's answered, such as to put a setting back. |

A step can also be `{"close": {"label": "Done", "tone": "good"}}`, which closes
the card before it; the next step asks about it. `"optional": true` beside
`title` leaves a scenario out unless `--only` names it.

Give the card its own buttons for the verdict ("It does", "It doesn't"), so
what the person saw comes back like any answer. An input named `note` is quoted
in the report.

The tests check every scenario
(`python3 -m unittest discover -s examples/tests`), and
`examples/check_fit.py` measures a card if you have the app's simulator build.
