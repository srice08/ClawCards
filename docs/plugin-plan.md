# Plan: the ClawCards OpenClaw plugin

Status: draft, 2026-12-14. Pairs with the ClawCards iOS app, on the App Store
since 2026-12-29.

## Why a plugin (and a skill inside it)

Omar Shahine's Lobster guides ([Plugins and Skills](https://lobster.shahine.com/guides/plugins/),
[Skills](https://lobster.shahine.com/guides/skills/),
[Plugin Sharing Research](https://lobster.shahine.com/reference/plugin-sharing/))
draw the line this plan follows:

- A **plugin** registers typed tools in the gateway, with its own config,
  hooks and background work. ClawCards needs that: packing and sending a
  balloon, updating in place, and watching `chat.db` for taps are code, not
  prose.
- A **skill** (`SKILL.md`) only teaches the agent to use tools it already has.
  Card *writing* (layout, tone, summaries, the bubble limits) is exactly that.
- So: one plugin that registers the tools and **ships the card-writing skill**
  (manifest `skills`). Plugin-bundled skills sit lowest in OpenClaw's skill
  precedence, so an owner can override ours with a workspace copy.

**The skill is the product surface.** The app owns a fixed set of components;
each user's claw decides layout, content, colors and actions per card. The
skill is what teaches a claw that vocabulary, so it can design cards for its
owner's own workflows (a grocery run, a print job, a PR review) that we never
anticipated, with no app update. The tools only validate, send and relay
answers. So the skill gets real investment: when to use a card vs plain text,
the component catalog, layout patterns per job (approve/decline, pick one,
fill a form, live status), the update-in-place lifecycle, the bubble limits,
and a "validate first" habit. Owners extend it with their own workspace
skills ("my house style for cards") on top of ours.

His operating advice also applies directly: gate with `plugins.allow`, shell
out with `execFile` (never a shell), keep secrets out of config, and narrow
tools per agent with `tools.deny` (e.g. a family agent that may not send cards).

## What the plugin does

| Piece | API | Does |
|---|---|---|
| `clawcards_send` | `api.registerTool` | Validate against `schema/card.v2.schema.json`, pack to a `data:` URL (deflate above 3 KiB), refuse over limits, run `imsg send-balloon` via `execFile`, record card id → message guid/session. An optional `text` goes first as a plain message (`imsg send-rich`, same chat), and the card only once it's sent (phase 4c). |
| `clawcards_update` | `api.registerTool` | Replace a sent card in place (same session, `--replace`). Refuses an id this agent didn't send, or sent in another conversation (`accessTo` in `src/tools.ts`). |
| `clawcards_validate` | `api.registerTool` | Validation + packed size only; no send. Cheap self-check for the model. |
| `clawcards_template` | `api.registerTool` | List, show, save and delete card templates; the other tools take `template` + `vars` in place of `card` (phase 4b). |
| `clawcards_answer` | `api.registerTool` | Whether a card was really answered, from the plugin's own record. Sends nothing. |
| Results watcher | `api.registerService` | Poll `chat.db` read-only for answer rows (the iMessage channel can't carry them; check 2), apply the trust rules, start a turn in the sending session with `enqueueSessionEvent` (check 3). |
| `clawcards` skill | manifest `skills: ["./skills"]` | How a claw designs its own cards: card vs text, components, patterns per job, update in place, limits. See "The skill is the product surface". |
| `openclaw clawcards doctor` | `api.registerCli` | Checks the config, imsg (version, bridge, `send-balloon`), that Messages' database can be read, and pinned templates; says how to fix each (`src/doctor.ts`). Sends nothing. `results --redact`: later. |

**Trust model, enforced in code** (README "Trust model"): a result counts only
if it answers a guid this plugin sent, comes from the chat that card was sent
to, names an action the card offered, and was sent before `exp`. In a direct
chat the person it was sent to can answer; in a group, only handles in
`owners`. One answer counts **per version** of a card, not per card: every
update points back at the original message, so a multi-step card is answered
several times under one guid. A tap on a replaced version still reaches the
agent, marked as such, and so does one on an expired card: the person's phone
shows it as answered, so the agent has to say it came too late. It's marked as
approving nothing, carries no `pinned` or `followedReply`, and doesn't use up
the version's one answer. Everything else is logged (redacted) and dropped. The
payload never decides who answered; labels and values come from our record.

### Config (`configSchema`, read via `api.pluginConfig`)

```json5
{
  // teamId: "ABCDE12345",    // only for your own build of the app; balloon id = MSMessageExtensionBalloonPlugin:<teamId>:com.quietnebula.clawcards.messages
  // balloonId: "...",        // full override instead of teamId
  imsgPath: "imsg",           // imsg >= 0.22.0, with `imsg launch` running
  recipients: [],             // chats a card may go to besides the current iMessage conversation
  sendTimeoutSeconds: 30,
  owners: [],                 // in a group chat, only these handles' answers count
  chatDbPath: "~/Library/Messages/chat.db",
  pollSeconds: 2,
}
```

Nothing is required. The App Store app's Team ID is the default
(`DEFAULT_TEAM_ID` in `src/config.ts`, and the same in
`phone-test/phone_test.py`): it's in every copy of the app, so it isn't a
secret. A value that's set but wrong is refused, never replaced by the default,
so cards don't quietly go to another app.

**Sending is limited** to the iMessage conversation the agent is in, or a
chat listed in `recipients`, so a prompt-injected agent can't send cards to
arbitrary people. Only the agent that sent a card may update it, and only from
the chat the card is in or the conversation that sent it (since 1.0.1; phase 5).

**No runtime dependency on `openclaw`.** The entry is a plain object with
`register` (accepted by OpenClaw's loader), and `src/host.ts` transcribes
the few SDK types used. Tests drive the real entry with a fake API and a
fake `imsg` executable.

## Repo layout

One repo, the plugin at the **root** so a plain `git:` install works without
needing subdirectory support, which `git:` installs lack (check 1):

```
openclaw.plugin.json      id "clawcards", configSchema, contracts.tools, skills
package.json              openclaw.extensions → ./src/index.ts (dev), runtimeExtensions → ./dist/index.js
dist/                     compiled JS, committed on release tags (git installs don't build)
src/
  index.ts                definePluginEntry: tools, service, cli
  card.ts                 validate (same schema subset as cardlib.py) + pack
  imsg.ts                 execFile wrapper for send-balloon
  results.ts              chat.db reader + trust filter
  state.ts                sent cards: id → guid, session, chat, exp, answered
skills/clawcards/SKILL.md
schema/  docs/  examples/  renderer.json   (unchanged; Python stays the reference)
test/                     node:test; golden fixtures shared with Python
```

The Python in `examples/` stays as the reference implementation and the
no-OpenClaw path.

## The contract stays single-sourced

- The TS packer must reproduce `examples/tests/fixtures/golden/v2/*.url`:
  plain URLs byte for byte, compressed ones as the same JSON inside. Those
  fixtures are frozen (CONTRIBUTING), so they become the cross-language
  test: Python, TS and the Swift app agree on the wire. Compressed bytes
  aren't the contract: they match on macOS but not on CI's Node 24 for Linux
  x64 (a different zlib build), and any valid DEFLATE stream decodes the
  same. The tests check that each side decodes what the other compresses.
  One consequence: a card whose compressed URL is within a few dozen bytes
  of the 7 KiB cap may pack on one machine and be refused on another. The
  skill should tell agents to leave headroom; a margin on the cap is a
  possible later fix.
- An answer has to fit too. It's the whole card plus a `result`, sent through
  `MSMessage.url`, which Apple limits to 5,000 characters. `cardUrl` and
  `card_url` refuse a card whose biggest answer could be longer
  (`largestAnswer`), counting what the app writes longer than we do and 2% for
  its compressor.
- Limits come from `renderer.json` and the same constants as `cardlib.py`;
  a test fails if they drift.
- `scripts/check-guide.py` grows a check that every JSON block in
  `SKILL.md` validates and its limits match, like it does for `cards.md`.

## Phases

**0. Checks — done 2026-12-14** (from OpenClaw source at 2026.12.10 and imsg)

1. **`git:` installs** (`src/plugins/git-install.ts`, `git-source-spec.ts`):
   the spec has no subdirectory form, so the plugin must sit at the repo root.
   Install clones, then runs `npm install --omit=dev --ignore-scripts`: **no
   build step**. Installed packages must ship compiled JS; a TypeScript entry
   is refused for installs ("TypeScript source fallback is only supported for
   source checkouts and local development paths",
   `package-entry-resolution.ts`). So: `openclaw.extensions: ["./src/index.ts"]`
   for `--link` development, `openclaw.runtimeExtensions: ["./dist/index.js"]`,
   and **`dist/` is committed on release tags** (CI checks it matches the
   source). Watch out: peer deps aren't omitted on install, so keep `openclaw`
   out of `dependencies` and check what `npm install` pulls in.
2. **Answers don't reach the agent through the iMessage channel.** imsg's
   watch/rpc does emit answer rows (types 2/3 aren't treated as reactions),
   but it only selects `payload_data` for polls, so the answer itself is
   missing. OpenClaw's `IMessagePayload` has no balloon or payload field,
   and a row with no text is dropped as "empty body"
   (`extensions/imessage/src/monitor/inbound-processing.ts`). **So the plugin
   owns a read-only `chat.db` watcher** (`registerService`), as `cardlib.py`
   does. A row of placeholder characters (U+FFFC) isn't dropped, though, and
   real taps have them: see phase 3.
   Later, upstream: ask imsg to include `payload_data` for third-party
   balloons, so the channel could carry answers itself.
3. **Waking the agent:** `api.runtime.system.enqueueSessionEvent(text,
   {agentId, sessionKey, expectedTarget})` starts a real turn (the passive
   `enqueueSystemEvent` doesn't; heartbeat wake helpers were removed). The
   tool context carries `agentId`, `sessionKey`, `deliveryContext` and
   `senderIsOwner`, so `clawcards_send` records the sending session and calls
   `captureSessionEventTarget` there; the watcher sends the accepted result
   back into that same conversation. Handles don't survive restarts:
   store `agentId`/`sessionKey` and capture again after a restart.
   `presentation: "internal"` and `idempotencyKey` are ignored on 2026.12.10,
   so dedupe on our side (the trust rule "once" already does).
   `deliveryContext` may also give the chat to send to, so the agent needn't
   pass `--chat` when it's already talking to the owner in iMessage.
4. **`send-balloon` is upstream**: openclaw/imsg#415, merged 2026-12-04,
   shipped in **imsg 0.22.0** (2026-12-09), as the CLI `send-balloon` and RPC
   `send.balloon`. It goes through the private API bridge, so
   `imsg launch` must be running. `doctor` checks imsg ≥ 0.22.0 and the bridge.
   The README and `cardlib.py` still say it isn't upstream; fix those.

**1. Core library** — done: `card.ts` validate + pack; golden fixture tests pass.

**2. Send/update/validate tools** — done: `tools.ts`, `imsg.ts` (`execFile`
only), `store.ts` (gateway keyed store), `targets.ts`, `config.ts`.

**3. Results** — done: `watcher.ts` (poll, claim, deliver), `answers.ts` (the
trust rules), `chatdb.ts` (read-only `node:sqlite`), `payload.ts` (the
archived URL in `payload_data`).
- An accepted answer is claimed and stored with its text before delivery, and
  isn't done until the agent's turn ends: the gateway's queue is in memory.
  If a turn fails or the gateway stops, the agent is told once more, marked as
  a possible repeat. Two turns is the most one tap can start.
- The agent's turn uses `createIfMissing`: a card may be answered after its
  session was reset, so the text stands alone.
- A tap's text is empty or only placeholder characters (U+FFFD U+FFFC on a
  real tap, 2026-12-04). OpenClaw drops only empty messages,
  so a `before_dispatch` hook ends the others before they start a turn about
  nothing. Only taps on cards this plugin sent, and on test cards: ids like
  `phonetest-0a1b2c-3`, sent straight from a Mac to try a phone. Stopping the
  gateway for such a test doesn't help: when it starts it goes back over the
  last two hours of messages.
- **Older gateways, from 2026.10.4** (`legacy.ts`): before
  `enqueueSessionEvent`, an answer is queued with `enqueueSystemEvent` and
  woken with `requestHeartbeat`, as OpenClaw's Slack buttons did. No receipt
  there (an answer stays open for ten minutes), so a turn that fails isn't retried. Delete it when the floor moves.
- Limits: the gateway must run on the Mac with Messages, with Full Disk
  Access.
- **Whose Apple ID:** OpenClaw suggests a dedicated one for the Mac but
  doesn't require it. On a shared one, the Mac's own messages count only in a
  chat with oneself, as in OpenClaw's iMessage channel; the owner's taps
  elsewhere look like the agent's own and are ignored.

**4. Skill** — done: `skills/clawcards/SKILL.md`, shipped by the manifest's
`skills: ["./skills"]`. Written for an agent that has the three tools rather
than the scripts: when a card beats text, the validate → send → answer → update
loop, what an answer looks like and how far to trust it, patterns per job, a
compact catalog of every component, the action kinds, what comes back, the
limits, and how an owner adds their own style. The agent can't measure a card,
so its layout rules come from measuring cards with the app's renderer
(`check_fit.py`): up to four `kv` lines, and two tappable rows with subtitles
(three without), because a third tall row makes the answered card too tall. `check-guide.py` holds
it to the schema like `cards.md`. It also checks the frontmatter OpenClaw
reads, the manifest and package entries, that it names exactly the plugin's
tools, that its sample answer has `src/answers.ts`'s wording and fields, that it
has no references to repo scripts, and a 32 KiB size cap.

**4b. Templates** — done: `src/templates.ts`, `clawcards_template`, the
skill's "Templates" section. A claw sends the same shapes again and again
(an approval, a daily status, a pick-one), and rewriting the whole card each
time costs tokens and drifts. A template is a saved card with slots:

- **Shape.** A v2 card whose strings may hold `{{name}}`, plus a `vars` list:
  `name`, `type` (`text` | `list`), `required` (a list: at least one item),
  `description`, `example`, and
  optional `maxLength` and `pattern` (a text var, or each field of a list
  item; a full match, compiled as `new RegExp(p, "u")`) and `max` (items in
  a list). A template may set `ttlMinutes`: the
  filled card's `exp` is that long after the send or update. The card `id` is
  a template string too (`"proposal-{{code}}"`), so each send gets its own.
- **Fill, exactly.** On the parsed card, never on JSON text: each string leaf
  has its `{{…}}` replaced once, left to right, and the inserted text is never
  scanned again, so a var holding `{{code}}`, `$each` or a quote is just text.
  `{"$each": "<list var>", "node": {…}}` may appear only in the template's own
  node arrays and becomes one node per item, with `{{item.<field>}}` inside. A
  list item must be an object of strings with exactly the declared fields.
  Every var's text is NFKC-normalized, and line breaks, control characters and
  invisible ones are refused (`src/hidden.ts`; joiners pass where a script or an
  emoji needs them, and so do England's, Scotland's and Wales's flags), before
  `maxLength` and `pattern` see it, so a zero-width or full-width look-alike
  can't slip past a pattern. An
  unknown, missing, over-long or non-matching var refuses the fill. No
  conditions or expressions. The result is validated like any card, so a
  template can't produce a card a hand-written one couldn't.
- **Tools.** `clawcards_send`, `_update` and `_validate` take either `card` or
  `template` + `vars`. New tool `clawcards_template`: `list` (names,
  descriptions, vars, pinned), `show`, `save` (checked by filling it with each
  var's `example`), `delete`.
- **Where they live.** Saved ones in the plugin's state store. Config
  `pinnedTemplates` lists operator templates as `{path, sha256}`: the plugin
  loads each only if the file's hash matches, else it isn't offered and a
  warning is logged. `save` and `delete` refuse a pinned name. Pinning guards
  against mistakes and look-alikes, not against an agent that can already
  edit the gateway's config.
- **Answers say where a card came from, per version.** Each recorded version
  keeps the template name and whether it was pinned. An update filled from the
  same pinned template keeps the name, and stays pinned only if it's identical
  to the last, pinned, version (a retry): one that shows something new isn't
  the card the operator pinned a meaning to. Any other update clears both. The answer's
  facts gain `"template": "<name>"` and `"pinned": true` for the version that
  was tapped. An operator's rules can then trust a tap on a pinned template
  (an approval) more than one on a card drawn freehand. Both come from our
  record, never the payload.
- **Tests.** Injection cases (quotes, nested `{{}}`, `$each` in a var), list
  items with extra or non-string fields, `max`, `maxLength`, `pattern`, a
  pinned file with the wrong hash, `save` over a pinned name, and a freehand
  update clearing `pinned` on that version only.
- **Skill.** A "Templates" section: list before drawing; save a shape you'll
  send again; update a saved one rather than forking it.

**4c. Lead text** — done: `clawcards_send` takes an optional `text`, sent as
a plain message just before the card, so an agent can say a proposal in full
and put only the gist and buttons on the card (a wall of text, then a card to
approve it). The card can then stay small, and the text shows where the card
can't (a Mac without the app, a notification).

- **Same path, same chat.** `imsg send-rich` goes over the private API bridge
  like `send-balloon`, so the two keep their order. `--no-dd-scan` sends the
  text at once rather than after a deferred scan, so it's on its way before
  the card and imsg returns its guid. It takes only `--chat`, so
  a `chat_id:N` target is looked up in `chat.db` (guid, else identifier), as
  `send-balloon --chat-id` does. Values are attached (`--text=…`), so a text
  starting with a dash is still text. At most 8000 characters, and no control
  characters (but line breaks and tabs), direction overrides or hidden
  characters: `src/hidden.ts` says which invisible ones are ordinary writing
  (Persian's non-joiner, a Hebrew line's direction marks) and pass.
- **Text first, card after.** The card goes only once the text is sent. A
  failed text sends nothing and frees the id; one that may have arrived sends
  no card either. A card that fails after its text says so, and tells the
  agent not to repeat the text. Updates send no text. The card's own send
  gets a full window: its record's time restarts once the text is sent.
- **Templates can require it.** A template's `text: {required?, includes?}`
  makes a send (and `validate`) need a lead text, holding `includes` (which
  implies `required`), filled with the vars: an approval's `"[{{code}}]"`. Its
  slots must be required text vars and can't be filled blank, so it can't
  match any text. A card sent this way keeps buttons only through an update
  filled the same way (`includes` as at the send); any other update may close
  it (`"actions": []`) but not ask anything its text never named. `validate`
  checks a text if given, and otherwise notes the rule (an update draft sends
  no text). `list` shows the rule. send-rich has no file
  option, so the text is in imsg's argv, unlike the card URL.

**4c. The card after the reply (0.1.0-beta.7)** — on a turn that needs a
reply, OpenClaw doesn't accept `NO_REPLY` after a plugin's send: only a
messaging tool's send or the final reply counts as the answer, so it asks the
model again and the text went twice. Now, in the conversation being answered,
`clawcards_send` and `clawcards_update` queue (`src/after-reply.ts`) and the
agent's own reply is the text. `before_tool_call` gives each call its run;
`reply_payload_sending` arms the run's batch when its final reply names what
the cards require (an approval's `[CODE]`; it never edits the reply);
`message_sent` carries no run (seen live in 0.1.0-beta.6's log-only probe), so
the first message sent in that session after arming decides: sent within
60 s, matching the run's own reply text and naming the code, and the batch goes
after a 3 s quiet window,
closing updates first and the new card last; anything else disarms it, and it
expires unsent (10 min unarmed), freeing the id. When the reply arrived but
something queued didn't follow (the send failed or didn't confirm, or the reply
didn't name the code), the watcher's `tell` starts one turn for the batch that
says what and why, stored and retried like an answer. No message started that
turn, so a retry in it goes at once and reports at once: it can't queue, fail and
wake the agent again. A reply that never arrived, an update a later one
overtook, and a card a restart left queued are only logged. Each item ends one way under a
claim in the gateway's store; a sweep retires cards a restart left queued. A
queued update records its version only when it goes; the version sent this way
is marked, and its taps say `"followedReply": true`. `text` is refused for the
current conversation, one new card per turn. Cards to another chat, and calls
with no run (a gateway without these hooks), keep the immediate path. So does
a turn no message started (`requesterSenderId` absent: a tap's wake, a
heartbeat): OpenClaw delivers its reply with no `reply_payload_sending`, so
nothing would send what waited, and a reply there is optional, so nothing goes
twice. (Not the tool hook's `requester`: Tool Search drops it.) An immediate
card whose lead text named its code is marked like one that followed a reply. Outside
the gateway (`registrationMode` other than `full`, e.g. listing CLI commands)
only the tools are declared and the runtime isn't read.

**4d. Closing a card keeps its design (0.1.0-beta.8)** — the app already draws
an answered card whole, with the answer in place of its buttons, and then the
agent's closing update replaced it with a bare title and badge. Now
`clawcards_update` takes an `id` and an `outcome` (`label`, `tone`), and the
plugin closes the card it sent: the same content, plus an action with that
label and a `result` naming it, so the app draws "Approved" where the buttons
were. No format or app change. The record keeps the card last sent with buttons
(real values, never shown to the agent) so a later outcome starts from it. The
closed version offers nothing, so its own row, read back in a chat with oneself,
is never an answer. A row they tapped stays ticked (the watcher notes the
action). The app doesn't redraw entered values, so a card with inputs is refused
and closed with a whole card instead, as is one sent before this. `void: true`
marks a card on record without sending anything, for one a newer card replaced:
its taps still arrive, but without `pinned` and `followedReply` and saying what
they asked was replaced, so an approval can't rest on the agent remembering. A
card whose send didn't confirm can be voided too: it has no session to update,
but it may be on the phone.

**4e. A tap's answer is the closed card** — after a tap, the agent closed the
card and then texted the same thing. Now the event says to end the turn with
`NO_REPLY` once the outcome is on the card, and to write a message only when it
adds something: a failure, a partial or different result, a card that couldn't
be updated, a question. A tap on a void, uncertain or earlier version always
gets a message, so its event doesn't say this. If they typed something before
the tap woke the agent, both share a turn that needs a reply and the update is
queued for it, so the event says to reply then. OpenClaw 2026.10.4 allows it:
the wake (`legacy.ts`) runs as a heartbeat, whose reply is optional, unlike a
turn a message started (4c). Recheck on gateways with `enqueueSessionEvent`.

**4f. What a Mac shows, and no filler** — from reading a day of real use:

- **A second line in the Mac's bubble.** Messages on a Mac draws a card as its
  template captions, and only the caption (the summary) was filled in, so an
  approval read as a bare title that never changed. `src/mac-line.ts` now
  writes the line under it from the card itself, sent as `imsg send-balloon
  --subcaption`: how the card stands ("✓ Approved"), its first facts, then how
  to answer. Whole facts only, with "…" where some are left out. Unlike the
  summary it's replaced with each update. The app icon beside it is still
  blank: a card sent from an iPhone carries one in its payload (`ai`), and
  imsg has no option for it.
- **No line after the text and card.** On a turn no message started, the
  proposal goes as the card's `text`, and the agent then ended with "The card is
  ready for approval". The result now says those two are the whole answer. A turn
  the plugin itself started (its message opens with `[ClawCards]`) ends with
  `NO_REPLY`, allowed there as in 4e. Any other, such as a forwarded email that
  another agent hands over, ends with one short line: OpenClaw 2026.10.4 requires
  a reply there, so after `NO_REPLY` it asks the model again and the text goes
  twice. 0.1.0-beta.14 asked for `NO_REPLY` on both. A tool isn't told what
  started its turn, so the note leaves that to the agent, which can see it.
- **An answered card isn't brought back.** An unchanged update keeps the
  version, and a version takes one answer, so bringing back a card they had
  already tapped showed them buttons that did nothing. That's now refused, at the
  call and again when a queued update goes, and the agent is told what they
  tapped.
- **A tap whose turn crashed is told again.** OpenClaw 2026.10.4 gives no receipt
  for the turn a tap starts, so a crash there lost the tap. Handling an answer
  always shows on its card (closed, updated or voided), so ten minutes after the
  tap the watcher looks: if the card is as it was, the agent is reminded once,
  marked as a possible repeat. Not for a card that can't be updated, or an
  answer the agent is told to check with them first (an uncertain one, or one to
  an earlier version). A card that something
  else updated meanwhile (live status) counts as handled.

**5. Release 1.0.0** — the first release for everyone, on ClawHub.
- `package.json` holds the name (its scope must be the ClawHub owner's), the
  version, and `openclaw.build.openclawVersion`: the newest OpenClaw the release
  was tested on. A test holds the README's install commands to them.
- As before, a release is a commit on top of `main` that adds `dist/`, tagged
  `v<version>` and not merged back. Publish to ClawHub from that tag.
- Before publishing: `clawhub package validate <folder>`, then `clawhub package
  publish <folder> --family code-plugin --dry-run`, and test that build on a real
  gateway and iPhone. A published version can't be changed.

**1.0.1** — who may change a card. ClawHub's review of 1.0.0 found that
`clawcards_update` checked only the agent: with several people talking to one
agent, someone in one chat could have it change or void a card in another by
its id.
- A change needs the same agent, and to come from the card's own chat or from
  the conversation that sent it. The record keeps that conversation's route
  (`deliveryContext`), now for a card someone there had sent to another chat
  too, so its answers' turns also start there. Not for a heartbeat's card: its
  route is only where someone last wrote, so only the card's own chat can change
  that one. Both sides come from OpenClaw's tool context, never from a parameter.
  A group's threads count as one conversation.
- The session isn't enough: OpenClaw's default (`session.dmScope` `main`) keeps
  everyone's direct messages in one. It decides only for a run no one's message
  started that is in no conversation or is a scheduled job's (each run of a job
  has its own key, compared without the `:run:` part).
- A turn told of an answer replies in the sending conversation, but holds what
  the person typed into the card. So until that turn ends (`InFlight` in
  `src/watcher.ts`), a run in that session that no message started may change
  only the answered card, others in its chat, and what it sent itself. OpenClaw
  doesn't tell a plugin which turn an event started, so while answers from
  several chats are being told in one session, any of those cards can be closed.
- Gateways before `enqueueSessionEvent` (2026.11.5) don't say when the turn ends:
  there it's ten minutes. An answer can also be read there in a turn a message
  started, which has that message's rights. If it was someone else's, the agent
  can't close the answered card until it's reminded, in a turn of its own.
- The iMessage channel names a direct chat by `chat_id:N` on some turns and by
  handle on others, so the two are compared through `chat.db`. If it can't be
  read, they count as different chats.
- An update from the sending conversation still needs the card's chat to be in
  `recipients`. A void sends nothing, so it doesn't.
- A refusal is the same for an id that was never sent, and `clawcards_send` says
  only that such an id is taken. No setting lets one chat change another's
  cards: nothing has needed it.
- Cards 1.0.0 sent to another chat have no route recorded, so only that chat can
  change them (and a job, its own).
- Not changed: in a group, anyone the agent answers can have it change the cards
  there. `chatDbPath` is one Messages database, so a `chat_id:N` from an iMessage
  account on another Mac isn't told apart. Saved templates are shared by every
  agent and conversation on the gateway; a pinned one can't be replaced.

**1.1.0** — checking a tap, and messages in order. First, the tap. `enqueueSessionEvent` (2026.11.5 and
later) makes an answer's text the turn's own message, so the agent can't tell it
from the same words typed or pasted. The older route put it in OpenClaw's own
`System:` lines. `clawcards_answer` takes a `cardId`:
- `ok: true` only in a turn no one's message started (`requesterSenderId` absent,
  and `inputProvenance`, if given, `internal_system` from a plugin), for an answer the same agent
  and session is being told of now (`InFlight`). Anything else gets a refusal that
  says nothing about the card, and is logged by id.
- `approves: true` needs more: a pinned card that followed its full text, tapped on
  the version still on show, told for the first time, on a gateway that says what
  started the turn. Each claim gives it once (`APPROVALS`), stored before it's said,
  so a crash costs a typed answer and never a second approval.
- `problem` says what spoils an answer to any card, approval or not: late, void, an
  earlier or uncertain version, a repeat, or a card changed since the tap.
- It checks the tap, not the model: a turn that skips the tool isn't stopped.

Second, the order. On a real gateway, closing a
card went about 3 s before the reply it should follow.
- The card had been sent on a turn that named the chat by handle, and was closed
  on one that named it by `chat_id:N`. 1.0.1 compared the two through `chat.db`
  only to decide who may change a card. Now whether a card or update waits for
  the reply, whether `chat` is the current conversation, and which open cards a
  new one is told of are decided the same way.
- A card sent with a `text` waits a second after it (`TEXT_GAP_MS`). Sent back to
  back, some cards were dated a few milliseconds before their text. That the gap
  cures it is a guess until it's seen on a phone.

Tried on a real gateway (OpenClaw 2026.11.35) and iPhone with 1.1.0-rc.1: an
Approve, a Decline and two Deletes were each accepted once, and every card came
after its text and closed after the change.

**6. Later** — publish to npm; optional Claude Code plugin from the same repo
(`.claude-plugin/plugin.json` reusing `skills/clawcards`, per Lobster's
"unified repo, dual entry points"); `checkFit` via the simulator.

## Risks

- **Plugin SDK is marked experimental.** Pin `peerDependencies.openclaw` and
  `openclaw.compat`; test on each gateway upgrade.
- **imsg version and bridge.** Needs imsg ≥ 0.22.0 and the private API bridge
  (`imsg launch`); `doctor` checks both.
- **chat.db semantics** (answer rows type 2 → 3, `any;-;` vs `iMessage;-;`)
  are observed, not documented by Apple; keep the fixture tests close to
  real rows.
- **Privacy.** Logs and errors never include handles, chat ids or message
  text unredacted.
