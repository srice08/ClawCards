# ClawCards

Interactive cards inside iMessage, sent by an AI agent running on a Mac.

An agent (for example one running on [OpenClaw](https://github.com/openclaw/openclaw))
composes a **card** as a small JSON document: text, rows, badges, progress,
form fields and native buttons. The ClawCards iMessage app draws it live in
the Messages thread on the recipient's iPhone. A tap sends the answer back to
the agent's Mac, and the agent can update the same card in place (pending,
then approved, then done).

## Status

The plugin is 1.0 and the app is on the App Store. They work together end to end.

| Part | State |
|---|---|
| The card format: JSON Schema, [card-writing guide](docs/cards.md), examples, frozen wire fixtures | This repo |
| The OpenClaw plugin: sends and updates cards, reads taps, and brings a [skill](skills/clawcards/SKILL.md) that teaches the agent to design cards | This repo, [releases](https://github.com/srice08/ClawCards/tags) ([plan](docs/plugin-plan.md)) |
| The iPhone app that draws cards | [On the App Store](https://apps.apple.com/us/app/clawcards/id6842279747), free |

## Quickstart

You need:

- a Mac signed in to Messages, running [OpenClaw](https://github.com/openclaw/openclaw)
  2026.10.4 or later with its iMessage channel set up;
- [openclaw/imsg](https://github.com/openclaw/imsg) 0.22.0 or later on that
  Mac, connected to Messages with `imsg launch`. That only works with macOS's
  System Integrity Protection turned off, which makes the whole Mac less
  protected: read [imsg's page on
  it](https://github.com/openclaw/imsg/blob/main/docs/advanced-imcore.md)
  before you decide;
- Full Disk Access for whatever runs the gateway (System Settings > Privacy &
  Security), so it can read the answers;
- the [ClawCards app](https://apps.apple.com/us/app/clawcards/id6842279747) on the iPhone that receives the cards.

**1. Install the plugin** from [ClawHub](https://docs.openclaw.ai/clawhub):

```bash
openclaw plugins install clawhub:@srice08/clawcards
```

Or from this repo, at a [release tag](https://github.com/srice08/ClawCards/tags).
A branch won't do, since only tags carry the compiled code:

```bash
openclaw plugins install git:github.com/srice08/ClawCards@v1.1.0-rc.1
```

Newer OpenClaw versions show what the plugin adds (its tools, skill and
command) and ask you to accept it. For the install from this repo, they first
ask whether you trust a source outside ClawHub.

If your config has a `plugins.allow` list, `clawcards` must be on it.

**2. Restart and check.** The doctor sends nothing; it says what is missing
and how to fix it.

```bash
openclaw gateway restart
openclaw clawcards doctor
```

**3. Try it.** In your iMessage conversation with the agent, ask: "Send me a
test card with two buttons."

### Settings

All under `plugins.entries.clawcards.config`. None is required.

| Setting | What it does |
|---|---|
| `owners` | In a group chat, only these people's answers count: phone numbers with country code, or email addresses. Without it, cards with buttons aren't sent to groups. In a direct chat, the person you're talking to can always answer. |
| `recipients` | Other chats the agent may send cards to, besides the conversation it's in. Anyone who can talk to the agent can have it send cards there. |
| `imsgPath` | The full path of `imsg`, if it isn't on the gateway's `PATH`. A gateway run as a service often has a shorter one than your terminal. |
| `chatDbPath` | Messages' database. Default `~/Library/Messages/chat.db`. |
| `sendTimeoutSeconds`, `pollSeconds` | How long a send may take (30), and how often to look for answers (2). |
| `teamId` | Only if you build the app yourself: your Apple Team ID. Cards go to the App Store app without it. `balloonId` gives the whole balloon id instead. |
| `pinnedTemplates` | Card templates the agent can use but not change: a list of `{path, sha256}`. |

## How it works

```
Mac (agent) ── imsg send-balloon ──▶ iPhone: Messages draws the card with the ClawCards app
     ▲                                     │ tap "Approve"
     └── chat.db: the answer row ◀─────────┘ sent as an update to the same card
```

An agent can lead a card with a plain message (`text`): the detail to read
goes first, then the card with the gist and the buttons.

The app owns a fixed set of components and decides how buttons behave. The
agent chooses the layout, content, colors and which actions each card has, so
new kinds of cards need no app update.

## Trust model

A tap on a card is worth exactly as much as a text reply from the same person
in the same chat. Who answered comes from the sender and the chat, never from
anything inside the card's payload. The plugin enforces this: a result
counts only from the chat the card was sent to, only for a card this agent
sent, only before the card expires, and only once for each version of it.

The message that tells the agent of a tap is ordinary text to it, and someone
could type or paste the same words. So the agent checks each one with
`clawcards_answer`, which reads the plugin's own record and confirms a tap only
in the turn the gateway started to tell of it. Nothing forces an agent to ask: if
a tap can approve something that matters, say in the agent's own rules that only
that tool's `approves` counts. It needs OpenClaw 2026.11.5 or later; before that it
never says a tap approves anything.

Changing a card is limited too, since one agent may talk to several people. A
card can be updated, closed or voided only by the agent that sent it, and only
from the chat it's in or the conversation that sent it. A scheduled job can
change the cards that job sent. An answer to a card counts as coming from the
chat it was given in, with whatever they typed into the card. OpenClaw says
where each request comes from, not the message or the agent. From anywhere else
the agent is told only that it can't change that card.

In a group chat, anyone the agent answers can ask it to change the cards there:
`owners` limits only whose answers count.

If more than one person can message your agent:

- Give each of them their own session, with OpenClaw's `session.dmScope` set to
  `"per-channel-peer"`. By default all direct messages share one, so the agent
  sees everyone's messages, and cards, together.
- Use OpenClaw 2026.11.5 or later. Before it, the agent can get one person's
  answer along with another's message, and the plugin can't tell them apart.
- Pin the card templates that matter (`pinnedTemplates`). Ones an agent saves
  are shared by every agent and conversation on the gateway, and any of them can
  replace one.

The plugin remembers a card for 30 days after it was last sent or updated. A tap
after that is ignored, and the agent isn't told.

## Testing on a real iPhone

[`phone-test/`](phone-test/README.md) runs a test with a person holding the
phone: it sends real cards, checks the answers and writes a report. You, or a
coding agent, can drive it.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security reports:
[SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
