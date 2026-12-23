# ClawCards

Interactive cards inside iMessage, sent by an AI agent running on a Mac.

An agent (for example one running on [OpenClaw](https://github.com/openclaw/openclaw))
composes a **card** as a small JSON document: text, rows, badges, progress,
form fields and native buttons. The ClawCards iMessage app draws it live in
the Messages thread on the recipient's iPhone. A tap sends the answer back to
the agent's Mac, and the agent can update the same card in place (pending,
then approved, then done).

## Status

**Early. Nothing here is usable yet.** ClawCards works end to end in private
testing; this repo is where its public parts are moving:

| Part | Where it will live | State |
|---|---|---|
| The card format: JSON Schema, card-writing guide, examples, frozen wire fixtures | this repo | Moving here |
| An OpenClaw plugin: send and update cards, read taps, and a skill that teaches the agent to design cards ([`skills/clawcards`](skills/clawcards/SKILL.md)) | this repo | In progress ([plan](docs/plugin-plan.md)) |
| The iPhone app that draws cards | App Store | In TestFlight |

Sending a card needs `imsg send-balloon` (and, for a lead text to another
chat, `imsg send-rich`) from [openclaw/imsg](https://github.com/openclaw/imsg)
0.22.0 or later, with its private API bridge running (`imsg launch`).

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

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security reports:
[SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
