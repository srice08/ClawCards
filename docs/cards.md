# Writing ClawCards cards

This page is for agents (and people) who compose ClawCards cards: small JSON
documents that the ClawCards iMessage extension draws as live, tappable
cards. It's the one page to read before writing a card. Everything on it is
checked by the repo's tests: every JSON block below validates, the reference
tables match [the schema](../schema/card.v2.schema.json), and the limits
match the sending code.

- **The contract** is [`schema/card.v2.schema.json`](../schema/card.v2.schema.json)
  (JSON Schema). This page explains it; when they disagree, the tests fail.
- **Validate before sending:** `examples/validate_card.py card.json` prints
  every problem with its path, or `ok` with the packed size.
- **Check the layout before sending, if you can:** `examples/check_fit.py card.json --png out/`
  measures the card with the app's own renderer and shows it to you
  ([Checking the layout](#checking-the-layout)). Line wraps and heights
  can't be worked out from the JSON, so this page gives no pixel budgets.
- **Working examples** are in [`examples/cards/`](../examples/cards/) (listed
  under [Examples](#examples)).

## How a card travels

1. You write the card as JSON.
2. The Mac packs it into a `data:` URL (base64, DEFLATE-compressed when
   large) and sends it with `imsg send-balloon`.
3. The iPhone draws it inside the Messages thread, with native buttons.
4. A tap sends an update back. The Mac reads it from `chat.db` as a
   [result](#results): which action, plus any input values.
5. You can then **replace the card in place** (pending, then done) with the
   same session.

Messages on a Mac can't draw cards; there, the card's `summary` stands in
for it. Write the summary so it makes sense alone, and treat a typed answer
like a tap. Only the first answer to each version counts. Don't send a separate text with
the card: it lands on the iPhone too, beside the card.

## Quick start

The smallest useful card: a header, two facts and two buttons.

```json
{
 "v": 2,
 "minRenderer": 2,
 "id": "dentist-0412",
 "summary": "Book the dentist: Tue 4/14, 9:30",
 "tint": "#0A84FF",
 "footer": "Agent · Health",
 "body": [
  {"type": "header", "icon": "calendar.badge.plus", "title": "Dentist", "subtitle": "Dr. Ortiz · cleaning"},
  {"type": "kv", "key": "When", "value": "Tue 4/14, 9:30"},
  {"type": "kv", "key": "Where", "value": "Elm St office"}
 ],
 "actions": [
  {"id": "book", "label": "Book it", "kind": "confirm"},
  {"id": "skip", "label": "Not now", "kind": "confirm"}
 ]
}
```

- `v` and `minRenderer` are both `2` today.
- `id` is yours: use it to match results and replacements to the card.
- `summary` is plain text for notifications, the transcript label and
  phones without the app. Make it a full sentence that stands alone.
- `body` is what shows in the thread; `actions` become buttons.

## A card with a full view

The thread bubble is small (see [Limits](#limits)). Put the essentials in
`body`, everything else in `expanded`, and add an `expand` action to open it.

```json
{
 "v": 2,
 "minRenderer": 2,
 "id": "groceries-wk49",
 "summary": "Grocery order for Saturday: 14 items, $86",
 "tint": "#30B158",
 "footer": "Agent · Groceries",
 "body": [
  {"type": "header", "icon": "cart.fill", "title": "Groceries", "subtitle": "Saturday 10–12",
   "badge": {"label": "Draft", "tone": "accent"}},
  {"type": "stats", "items": [
   {"value": "14", "label": "Items"},
   {"value": "$86", "label": "Total"},
   {"value": "2", "label": "Swaps", "tone": "warn"}
  ]}
 ],
 "expanded": [
  {"type": "header", "icon": "cart.fill", "title": "Groceries", "subtitle": "Saturday 10–12"},
  {"type": "callout", "text": "Oat milk is out; swapped for the store brand.", "tone": "warn", "icon": "arrow.triangle.swap"},
  {"type": "checklist", "name": "items", "items": [
   {"id": "milk", "label": "Oat milk (store brand)", "checked": true},
   {"id": "eggs", "label": "Eggs, 12", "checked": true},
   {"id": "basil", "label": "Basil", "checked": false}
  ]},
  {"type": "field", "name": "note", "label": "Note for the shopper"}
 ],
 "actions": [
  {"id": "place", "label": "Place order", "kind": "submit", "icon": "checkmark"},
  {"id": "open", "label": "Review", "kind": "expand"}
 ]
}
```

`submit` sends the inputs from both views: here the checked item ids and
the note.

## Reference

Every table below lists a type's fields. `Required` is `yes` or blank. A
type like `[node]` is an array of nodes; `tone` and the other names in
backticks are [value lists](#values). `items[].label` is a field of each
item in `items`. Unknown fields are refused, so spell them exactly.

### Card fields

| Field | Type | Required | Notes |
|---|---|---|---|
| `v` | `2` | yes | Schema version. |
| `minRenderer` | integer 1–2 | yes | Oldest app that can draw the card. Use `2`. Older apps show the summary. |
| `id` | string | yes | Your id for the card. Keep it the same when you replace the card. |
| `summary` | string | yes | Plain-text fallback: notifications, transcript label, phones without the app. |
| `tint` | string | | `#RRGGBB`. Colors accents only; the renderer adjusts it for contrast. |
| `footer` | string | | Who sent the card, e.g. `Agent · Travel`. Drawn in the tinted strip across the card's top (the name is kept for compatibility). |
| `exp` | number | | Expiry, seconds since 1970. From then on the app takes no answers; ignore results after it. |
| `body` | [node] | yes | Nodes shown in the thread. |
| `expanded` | [node] | | Nodes for the full-screen view. Without it, the full view shows `body`. |
| `actions` | [action] | yes | Buttons. May be empty for a status card. |
| `result` | result | | Set by the phone when someone answers. Never set it yourself. |

### Action fields

| Field | Type | Required | Notes |
|---|---|---|---|
| `id` | string | yes | Unique within the card. Comes back as `result.actionId`. |
| `label` | string | yes | Button text. One or two words. |
| `kind` | `actionKind` | yes | What a tap does; see [Actions](#actions). |
| `destructive` | boolean | | Drawn red and confirmed a second time. |
| `consequence` | string | | For a `destructive` action: what happens if they go ahead, shown when it asks again. Without it, the card's `summary` shows. |
| `value` | string | | Comes back as `result.value`. |
| `url` | string | | For `local`: an `https:`, `maps:` or `tel:` URL. |
| `icon` | string | | SF Symbol name. Shown on an inline `button`, and in the bar only when it has one button. |

### Result fields

| Field | Type | Required | Notes |
|---|---|---|---|
| `actionId` | string | yes | The action that was tapped. |
| `value` | string | | That action's `value`. |
| `values` | object | | Input values by input `name`; see [Results](#results). |
| `values.*` | string | | One input's value. |
| `renderer` | integer | yes | The answering app's renderer version. |
| `at` | number | yes | When it was answered, seconds since 1970. |

### Layout nodes

#### `vstack`

Children stacked vertically (the body already is one).

| Field | Type | Required | Notes |
|---|---|---|---|
| `children` | [node] | | |

```json
{"type": "vstack", "children": [{"type": "text", "text": "One"}, {"type": "text", "text": "Two"}]}
```

#### `hstack`

Children side by side. Keep to two or three short items at bubble width.

| Field | Type | Required | Notes |
|---|---|---|---|
| `children` | [node] | | |

```json
{"type": "hstack", "children": [{"type": "badge", "label": "Paid", "tone": "good"}, {"type": "spacer"}, {"type": "text", "text": "$42", "style": "title"}]}
```

#### `section`

A titled group. The title is drawn small and uppercase.

| Field | Type | Required | Notes |
|---|---|---|---|
| `title` | string | | |
| `children` | [node] | | |

```json
{"type": "section", "title": "Flights", "children": [{"type": "row", "title": "SEA → LIS", "trailing": "Mar 3"}]}
```

#### `divider`

A thin line.

| Field | Type | Required | Notes |
|---|---|---|---|

```json
{"type": "divider"}
```

#### `spacer`

Flexible space; in an `hstack` it pushes items apart.

| Field | Type | Required | Notes |
|---|---|---|---|

```json
{"type": "spacer"}
```

#### `tabs`

Segmented tabs, each with its own nodes. Meant for `expanded`; too tall for
the thread.

| Field | Type | Required | Notes |
|---|---|---|---|
| `tabs` | [object] | yes | |
| `tabs[].title` | string | yes | |
| `tabs[].icon` | string | | SF Symbol name. |
| `tabs[].children` | [node] | yes | |

```json
{"type": "tabs", "tabs": [{"title": "Plan", "icon": "map", "children": [{"type": "text", "text": "Day 1: arrive"}]}, {"title": "Budget", "children": [{"type": "kv", "key": "Total", "value": "$1,840"}]}]}
```

### Display nodes

#### `header`

Icon, title, subtitle and an optional badge. Start almost every card with
one. When the header is the card's first node, its badge shows at the right
of the card's top strip, beside the `footer` text, and the title gets the
row's full width.

| Field | Type | Required | Notes |
|---|---|---|---|
| `icon` | string | | SF Symbol name. |
| `title` | string | yes | |
| `subtitle` | string | | One line. |
| `badge` | object | | State, e.g. Queued / Done. |
| `badge.label` | string | yes | |
| `badge.tone` | `tone` | | |

```json
{"type": "header", "icon": "shippingbox.fill", "title": "Package", "subtitle": "Arrives today", "badge": {"label": "Out", "tone": "accent"}}
```

#### `text`

A paragraph. `title` is bold, `caption` is small and gray, `mono` is
monospaced.

| Field | Type | Required | Notes |
|---|---|---|---|
| `text` | string | yes | |
| `style` | `textStyle` | | Default `body`. |

```json
{"type": "text", "text": "Gate changed to B12.", "style": "caption"}
```

#### `kv`

A label on the left, a value on the right.

| Field | Type | Required | Notes |
|---|---|---|---|
| `key` | string | yes | |
| `value` | string | yes | |

```json
{"type": "kv", "key": "Total", "value": "$86.20"}
```

#### `row`

A list row. With `action`, the row is tappable, fires that action, and the
action leaves the button bar. After an answer, the chosen row is
highlighted.

| Field | Type | Required | Notes |
|---|---|---|---|
| `title` | string | yes | |
| `subtitle` | string | | |
| `trailing` | string | | Short text on the right. |
| `action` | string | | Id of one of the card's actions. |

```json
{"type": "row", "title": "Kamonegi", "subtitle": "Soba", "trailing": "$$"}
```

#### `badge`

A small colored pill.

| Field | Type | Required | Notes |
|---|---|---|---|
| `label` | string | yes | |
| `tone` | `tone` | | |

```json
{"type": "badge", "label": "Overdue", "tone": "bad"}
```

#### `stats`

Two to four number tiles. Keep values short ("70°", "$3.2k", not
"Unlocked"): a long value shrinks to fit its tile and looks smaller than its
neighbours. Tiles in a row share one height.

| Field | Type | Required | Notes |
|---|---|---|---|
| `items` | [object] | yes | |
| `items[].value` | string | yes | |
| `items[].label` | string | yes | |
| `items[].icon` | string | | SF Symbol name. |
| `items[].tone` | `tone` | | |

```json
{"type": "stats", "items": [{"value": "3", "label": "Flights"}, {"value": "1", "label": "Gap", "tone": "warn"}]}
```

#### `timeline`

Steps with a state each. Three items fit in the thread; put longer ones in
`expanded`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `items` | [object] | yes | |
| `items[].time` | string | | |
| `items[].title` | string | yes | |
| `items[].subtitle` | string | | |
| `items[].icon` | string | | SF Symbol name. |
| `items[].state` | `timelineState` | | Default `upcoming`. |

```json
{"type": "timeline", "items": [{"time": "9:02", "title": "Shipped", "state": "done"}, {"title": "Out for delivery", "state": "current"}, {"title": "Delivered"}]}
```

#### `chart`

A bar or line chart (Swift Charts). Best in `expanded`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `kind` | `chartKind` | | Default `bar`. |
| `title` | string | | |
| `unit` | string | | Axis unit, e.g. `°F`. |
| `points` | [object] | yes | |
| `points[].label` | string | yes | |
| `points[].value` | number | yes | |
| `highlight` | string | | Label of a point to emphasize. |

```json
{"type": "chart", "kind": "bar", "title": "Spend by day", "unit": "$", "points": [{"label": "Mon", "value": 12}, {"label": "Tue", "value": 40}], "highlight": "Tue"}
```

#### `ring`

A progress ring with a label beside it. `value` is a fraction.

| Field | Type | Required | Notes |
|---|---|---|---|
| `value` | number 0–1 | yes | A fraction: `0.6`, not `60`. |
| `label` | string | yes | |
| `sublabel` | string | | |

```json
{"type": "ring", "value": 0.6, "label": "Printing", "sublabel": "1h 20m left"}
```

#### `progress`

A progress bar. `value` is a fraction.

| Field | Type | Required | Notes |
|---|---|---|---|
| `value` | number 0–1 | yes | A fraction: `0.6`, not `60`. |
| `label` | string | | |

```json
{"type": "progress", "value": 0.25, "label": "Uploading 1 of 4"}
```

#### `swatches`

A row of colors with labels.

| Field | Type | Required | Notes |
|---|---|---|---|
| `items` | [object] | yes | |
| `items[].hex` | string | yes | `#RRGGBB`. |
| `items[].label` | string | yes | |

```json
{"type": "swatches", "items": [{"hex": "#2E2E2E", "label": "Charcoal"}, {"hex": "#F2C14E", "label": "Mustard"}]}
```

#### `callout`

A tinted note: a warning, a gap, a tip.

| Field | Type | Required | Notes |
|---|---|---|---|
| `text` | string | yes | |
| `tone` | `tone` | | |
| `icon` | string | | SF Symbol name. |

```json
{"type": "callout", "text": "No hotel for Mar 5.", "tone": "warn", "icon": "exclamationmark.triangle.fill"}
```

#### `table`

Columns and rows of text. Wide; use in `expanded`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `columns` | [string] | yes | |
| `rows` | [[string]] | yes | Each row has one string per column. |

```json
{"type": "table", "columns": ["Item", "Cost"], "rows": [["Flights", "$920"], ["Hotel", "$640"]]}
```

### Input nodes

Inputs stay on the phone until an action that round-trips (`confirm`,
`choice` or `submit`) sends them in [`result.values`](#results), keyed by
`name`. Give every input a distinct `name`.

#### `chips`

Tappable options, one or several (`multi`).

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes | |
| `label` | string | | Shown above the chips. |
| `options` | [string] | yes | At least one, each different, with no commas: picks come back joined by them. |
| `multi` | boolean | | Allow several. |

```json
{"type": "chips", "name": "time", "label": "Time", "options": ["6:00", "6:45", "7:30"]}
```

#### `choice`

The same control as `chips`, without a label. Prefer `chips`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes | |
| `options` | [string] | yes | As for `chips`. |
| `multi` | boolean | | |

```json
{"type": "choice", "name": "size", "options": ["S", "M", "L"]}
```

#### `checklist`

Items to tick, each with an id. `checked` items start ticked.

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes | |
| `items` | [object] | yes | |
| `items[].id` | string | yes | Comes back in the value. Each different, with no commas. |
| `items[].label` | string | yes | |
| `items[].checked` | boolean | | Starts ticked. |

```json
{"type": "checklist", "name": "fixes", "items": [{"id": "lock", "label": "Lock the door", "checked": true}, {"id": "lights", "label": "Lights off"}]}
```

#### `field`

A text field. `label` is its placeholder. `number` shows a number pad;
`date` and `time` are plain text fields for now, so say the format in the
label.

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes | |
| `label` | string | | Placeholder text. |
| `input` | `fieldInput` | | Default `text`. |

```json
{"type": "field", "name": "guests", "label": "Guests", "input": "number"}
```

#### `toggle`

An on/off switch.

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes | |
| `label` | string | | |

```json
{"type": "toggle", "name": "notify", "label": "Text me when it ships"}
```

#### `button`

Places one of the card's actions inline as a prominent button, instead of
in the bar. When the body has a `button`, the bar draws nothing prominent.

| Field | Type | Required | Notes |
|---|---|---|---|
| `action` | string | yes | Id of one of the card's actions. |

```json
{"type": "button", "action": "approve"}
```

### Values

| List | Values |
|---|---|
| `tone` | `neutral`, `good`, `warn`, `bad`, `accent` |
| `textStyle` | `title`, `body`, `caption`, `mono` |
| `fieldInput` | `text`, `number`, `date`, `time` |
| `timelineState` | `done`, `current`, `upcoming`, `warn` |
| `chartKind` | `bar`, `line` |
| `actionKind` | `confirm`, `choice`, `submit`, `local`, `expand` |

`accent` uses the card's tint. An app that meets a value it doesn't know
falls back to a default, but `validate_card.py` refuses it first.

## Actions

| Kind | A tap… | Sends a result |
|---|---|---|
| `confirm` | answers yes/no style (Approve, Decline) | yes |
| `choice` | picks one of several; set `value` to what was picked | yes |
| `submit` | sends the card's inputs (forms, checklists) | yes |
| `local` | opens `url` on the phone (`https:`, `maps:`, `tel:`) | no |
| `expand` | opens the full view (`expanded`) | no |

How the renderer draws them:

- Buttons are native and bound to their action ids. A card's text can't
  change what a button does.
- The first round-trip action that isn't destructive is the **primary**,
  drawn prominent. Put the one you expect first.
- Destructive actions are red and ask a second time: the label as a
  question ("Cancel print?") over the action's `consequence`. Say there
  what happens if they go ahead and whether it can be undone, in a sentence
  or two: "Stops at 62%. It can't be resumed." Without one, the card's
  `summary` shows, as it does in apps too old to know the field. The
  question and the red button always use the label.
- At most three actions show in the thread bar; `expand` hides once the
  full view is open. Actions placed by a `row` or `button` (in either view)
  leave the thread's bar; the full view's bar keeps any it doesn't draw.
- With two or more buttons, the bar drops icons: keep labels short.
- Once answered, the card shows the answer instead of the bar, and no
  further taps are sent.
- Once expired (`exp`), an unanswered card says **Expired** in place of its
  answer buttons and sends no answers; `local` and `expand` still work. Apps
  from before this keep the buttons, so check the time a result was sent.
- A `local` link opens by way of the ClawCards app: Messages lets an
  iMessage app open only its own app, so the phone shows ClawCards for a
  moment, then the link's app (Safari, Maps, the phone, or an app that
  claims the `https:` link, such as Uber).

## Results

A tap on a round-trip action comes back as an update to the card, with a
`result`:

```json
{"actionId": "place", "values": {"items": "eggs,milk", "note": "Ring twice"}, "renderer": 2, "at": 1796025600}
```

- `actionId` is the action's `id`; `value` is its `value` if it has one.
- `values` holds the card's inputs (both views), by `name`. It's absent when
  the card has no inputs, and an input the person never touched may be
  missing.
  - `field`: the text typed.
  - `chips`, `choice`: the option picked, or `""` if unpicked. With
    `multi`, the options picked, sorted and joined with commas.
  - `checklist`: the ids ticked, joined with commas.
  - `toggle`: `"true"` or `"false"`.
- `renderer` tells you what the phone can draw, so you can choose
  `minRenderer` next time.

`examples/cardlib.py` reads results from `chat.db` (`results_since`), and
[`card_loop.py`](../examples/card_loop.py) shows a whole round trip.

**Trust.** A result has exactly the trust of a text reply from the same
sender. Decide who answered from the sender handle and chat that `chat.db`
reports, never from anything in the card. Count a result only if it
answers a card you sent (by message guid), once for each version of the
card, and before `exp`. Tell someone who tapped too late: their phone shows
the card as answered.

## Updating a card in place

Send a new card into the same Messages session to replace the bubble:
`send_card.py --replace <card id>` (or `imsg send-balloon --session <uuid>
--replace <guid>`). Use it for live status (Queued, then 60%, then Done)
and to show the outcome after an answer.

- Keep `id` and `summary` the same. Messages keeps the session's **first**
  summary as the label above the bubble, so write "Print: Desk organizer",
  not "Print: Desk organizer, queued". Put the state in the card: a header
  badge, a ring, a timeline.
- To close a card after an answer, send it again with `"actions": []` and a
  header badge for the outcome (`card_loop.py`'s `outcome_card` does this).
- Every update points back at the original card. Read results by the
  original's guid.

## Limits

| Limit | Value | Why |
|---|---|---|
| Card JSON | 24 KB | Refused before packing. |
| Compressed above | 3 KB | Larger cards (with `minRenderer` 2) are sent DEFLATE-compressed. |
| Packed URL | 7 KB | `imsg send-balloon` refuses larger. |
| Packed answer | 5,000 characters | An answer is the whole card plus its `result`, and Messages sends no longer URL. A card whose biggest answer could be longer is refused, counting every option picked and 500 characters in each field. |
| Bubble height | 300 pt | Messages caps the bubble in the thread. |
| Bubble width | 268.67 pt | The narrowest iPhone bubble measured. |
| Actions in the thread | 3 | More only show in the full view. |
| Newest `minRenderer` | 2 | What current apps draw. |

A card taller than the bubble still works, but can't be answered in the
thread: the body fades, and its answer buttons give way to **Open to
answer**, which opens the full view (a card without them offers **Open**).
The full view shows `expanded` if the card has it, so put everything an
answer depends on there too. Treat it as a bug in the card:
[the layout check](#checking-the-layout) fails it and `send_card.py` refuses
it.

## Checking the layout

How tall a card is depends on fonts, line wraps and the phone, so measure it
instead of estimating. This needs the app on an iOS simulator, which takes
Xcode and the app's source; that isn't public yet. In the app's repo, `make
fit-sim` installs it. Without it, follow the [style guide](#style-guide):
`send_card.py` says the layout wasn't checked, and sends anyway.

```bash
examples/check_fit.py card.json --png out/
```

It lays the card out with the extension's own bubble code at each measured
bubble width and prints:

- the height at each width against the 300 pt cap, and whether it fits;
- the height for someone who has set larger text (two steps up in the iPhone's
  settings), with a note if it doesn't fit or cuts off a label there;
- the height of each part at the narrowest width: the top strip, each body
  node (`body[2] timeline`) and the rest (padding, spacing, action bar);
- the height once answered, for each round-trip action: the answered card
  replaces the card in the same bubble, so it must fit too;
- notes on how the renderer will treat the card, e.g. that a fourth action
  is hidden in the thread, or that `expanded` has no `expand` action to open
  it;
- a note for each action label, header title or subtitle, or `kv` key or
  value that is cut off (a long `kv` line wraps instead, so it adds height),
  with the widths it is cut off at. How much fits depends on the letters
  and on how many actions share the bar;
- with `--png`, light and dark images at iPhone bubble size. Look at them.

It exits 1 if the card doesn't fit or cuts off text, and 2 if it couldn't
check (no simulator, or no PNGs when you asked for them). To fix a tall
card, move the largest body node it names into `expanded`, or shorten the
text that wraps. To fix cut-off text, shorten it, or move an action out of
the bar. A note about larger text doesn't fail the card, but fix it too: for
those people its buttons give way to **Open to answer**. `--json` prints the raw
report.

## Style guide

What the renderer does for you, so a card doesn't have to:

- A leading header's badge moves to the top strip, so the title gets the
  row's full width.
- The thread is set tighter than the full view, and text follows the size the
  reader chose.
- Text colors are adjusted to stay readable on the bubble in light and dark
  mode, whatever the tint. Filled buttons and chips get black or white text.
- With two or more buttons the bar drops icons; only the primary action is
  filled; destructive actions are red and ask twice.
- A card taller than the bubble fades its body, and its answer buttons give
  way to **Open to answer**: it is answered only in the full view. That is
  a fallback, not a layout.

What a card should do:

- **One glance in the thread, everything else in `expanded`.** The body is
  a header plus one compact block, or two very short ones, and one row of
  buttons: stats and a caption, a short timeline, a few rows or `kv` lines.
  A card that fills the bubble looks heavy in a conversation, and overflows for
  anyone who reads with larger text. Lists, charts, tables and longer forms
  go in `expanded`, with an `expand` action. [Check the
  layout](#checking-the-layout) to see whether it fits.
- **Short text.** Titles and subtitles of a few words, badge labels of one
  word, stat values of a few characters, action labels of one or two words.
  Once tapped, the card shows the chosen label in place of the bar (a submit
  adds "· N answers").
- **Summaries describe the thing, not its state** (see
  [Updating a card in place](#updating-a-card-in-place)).
- **Tints are accents.** Don't use the tint as the only signal: pair it
  with a word or an icon.
- **Icons are SF Symbols** (`printer.fill`, `cart.fill`). An unknown name
  draws nothing.
- **Keep content honest.** The summary and the card should say the same
  thing; the summary is all some people see.

## Versioning

Cards stay in the Messages history, so the app must draw old cards forever.
Two fields version a card:

- `v` is the JSON shape. It changes only on a breaking change, with a new
  schema file. Today it's `2`.
- `minRenderer` is the oldest app that can draw the card. New components or
  values raise it. An app older than `minRenderer` shows the summary
  instead, so a card that can't be answered never looks as if it can.

## Sending

From the Mac that runs imsg 0.22.0 or later, with `imsg launch` running:

```bash
export CLAWCARDS_BALLOON='com.apple.messages.MSMessageExtensionBalloonPlugin:<TEAMID>:com.quietnebula.clawcards.messages'
examples/validate_card.py card.json
examples/check_fit.py card.json --png out/
examples/send_card.py --chat '<chat id>' card.json
examples/send_card.py --chat '<chat id>' card-step2.json --replace <card id>
examples/watch_results.py --redact
```

`send_card.py` validates the card too and refuses a bad one. If a simulator
has the app, it also checks the layout and refuses a card taller than the
bubble (`--allow-overflow` sends it anyway, `--no-fit` skips the check).

## Examples

Each is a complete, synthetic card in [`examples/cards/`](../examples/cards/).

| Card | Shows |
|---|---|
| [`travel-import`](../examples/cards/travel-import.json) | Approve an import; a flagged gap in the thread, a timeline and a field in the full view |
| [`dinner-pick`](../examples/cards/dinner-pick.json) | Time chips plus tappable restaurant rows; one tap sends both |
| [`print-job`](../examples/cards/print-job.json) | Live status with a ring; a destructive Cancel |
| [`print-job-step2`](../examples/cards/print-job-step2.json) | The same card, updated in place |
| [`print-job-step3`](../examples/cards/print-job-step3.json) | …and finished |
| [`pr-review`](../examples/cards/pr-review.json) | CI timeline, diff stats, Merge / Hold, a table when expanded |
| [`inbox-triage`](../examples/cards/inbox-triage.json) | One line per email; the full view asks several questions with one Submit |
| [`package`](../examples/cards/package.json) | Delivery timeline with a tracking link (`local`) |
| [`package-step2`](../examples/cards/package-step2.json) | The same card, updated in place |
| [`home-check`](../examples/cards/home-check.json) | A pre-checked checklist and one tap to submit it |
| [`morning-brief`](../examples/cards/morning-brief.json) | A compact summary that expands to a chart and a timeline |
| [`trip-artifact`](../examples/cards/trip-artifact.json) | A compact card that opens a tabbed mini-app (itinerary, budget, packing) |
| [`hotel-found`](../examples/cards/hotel-found.json) | A booking found in email: details as `kv` lines, Add to trip, and a View link (`local`) |
| [`hotel-found-step2`](../examples/cards/hotel-found-step2.json) | The same card after Add, keeping only the booking link |
| [`arrival`](../examples/cards/arrival.json) | A travel day, live: in flight with a progress bar |
| [`arrival-step2`](../examples/cards/arrival-step2.json) | …landed: an inline ride button (an `https:` app link), directions (`maps:`) and an offer to ask for early check-in |
| [`arrival-step3`](../examples/cards/arrival-step3.json) | …and on the way to the hotel, with a short timeline |
| [`agent-task`](../examples/cards/agent-task.json) | A long agent task with a ring, its steps in the full view, and a destructive Stop |
| [`agent-task-step2`](../examples/cards/agent-task-step2.json) | The same task, further along |
| [`agent-task-step3`](../examples/cards/agent-task-step3.json) | …finished: tappable result rows to pick one, a table in the full view |
| [`draft-reply`](../examples/cards/draft-reply.json) | Approve a message before the agent sends it; the full view takes requested changes |
| [`charge-check`](../examples/cards/charge-check.json) | An unusual charge: Mine, or a destructive Not mine |
| [`charge-check-step2`](../examples/cards/charge-check-step2.json) | The same card after Not mine: what the agent did, as a timeline, and a `tel:` link |
| [`restock`](../examples/cards/restock.json) | A pre-ticked shopping checklist submitted with one tap |
