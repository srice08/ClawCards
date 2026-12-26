// The line under the summary on a Mac, where the app can't draw the card.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { closedCard, type Card } from "../src/card.ts";
import { macLine } from "../src/mac-line.ts";

const cards = new URL("../examples/cards/", import.meta.url);
const example = (name: string): Card => JSON.parse(readFileSync(new URL(`${name}.json`, cards), "utf8"));
const card = (over: Record<string, unknown>): Card => ({ v: 2, minRenderer: 2, id: "c", summary: "Trip: 1 change", body: [], actions: [], ...over });
const approve = [{ id: "a", label: "Approve", kind: "confirm" }, { id: "d", label: "Decline", kind: "confirm" }];
const kv = (key: string, value: string) => ({ type: "kv", key, value });

describe("the line a Mac shows under the summary", () => {
  test("gives the facts, then how to answer", () => {
    assert.equal(macLine(card({ body: [{ type: "header", title: "Trip" }, kv("Hotel", "Jun 5–8")], actions: approve })),
      "Hotel: Jun 5–8 · Approve or Decline on iPhone, or reply here");
  });

  test("a card with nothing but its title still says how to answer", () => {
    assert.equal(macLine(card({ body: [{ type: "header", title: "Trip: 1 change" }], actions: approve })), "Approve or Decline on iPhone, or reply here");
  });

  test("a closed card says its outcome first, and no longer asks", () => {
    const open = card({ body: [kv("Hotel", "Jun 5–8")], actions: approve });
    const closed = (label: string, bad: boolean, tapped?: string) => macLine(closedCard(open, label, bad, 1, tapped).card);
    assert.equal(closed("Stay added", false, "a"), "✓ Stay added · Hotel: Jun 5–8");
    assert.equal(closed("Stay added", false), "✓ Stay added · Hotel: Jun 5–8", "closed without a tap");
    assert.equal(closed("Declined", true, "d"), "Declined · Hotel: Jun 5–8", "no tick on a bad one");
  });

  test("a card closed whole shows its badge", () => {
    assert.equal(macLine(card({ body: [{ type: "header", title: "Tap", badge: { label: "Accepted", tone: "good" } }, kv("Price", "$240")] })), "Accepted · Price: $240");
  });

  test("leaves out what the summary or an earlier fact already says", () => {
    assert.equal(macLine(card({ summary: "Package: desk mat, arrives Thursday", body: [{ type: "header", title: "Desk mat", subtitle: "Arrives Thursday" }] })), "");
    assert.equal(macLine(example("package")), "In transit, Portland, OR · Arrives Thursday");
  });

  test("a fact found only inside another word or number is still said", () => {
    assert.equal(macLine(card({ summary: "London flat: heating", body: [{ type: "header", title: "Heating", badge: { label: "On" } }] })), "On");
    assert.equal(macLine(card({ body: [{ type: "text", text: "5 days" }, { type: "text", text: "15 days (max.)" }] })), "5 days · 15 days (max.)");
  });

  test("shows whole facts only, and says when there are more", () => {
    const line = macLine(card({ body: [kv("Outbound", "SY 101, Jun 5, 9:40"), kv("Return", "SY 102, Jun 12, 18:05"), kv("Seats", "14A")] }));
    assert.equal(line, "Outbound: SY 101, Jun 5, 9:40 · …", "not the third without the second");
    const long = macLine(card({ body: [{ type: "text", text: "word ".repeat(40) }] }));
    assert.match(long, /^(word )+word…$/);
    assert.ok([...long].length <= 60);
  });

  test("fits two lines of a Mac's bubble, how to answer included", () => {
    const change = kv("Twelve chars", "twenty-two characters!"); // as long as an approval's change may be
    assert.equal(macLine(card({ body: [change], actions: approve })), "Twelve chars: twenty-two characters! · Approve or Decline on iPhone, or reply here");
    const long = macLine(card({ body: [{ type: "text", text: "word ".repeat(40) }], actions: approve }));
    assert.match(long, /^(word )+word… · Approve or Decline on iPhone, or reply here$/);
    assert.ok([...long].length <= 86, long);
  });

  test("rows to pick from are named once; long button names make way", () => {
    assert.match(macLine(example("dinner-pick")), / · Pick on iPhone, or reply here$/);
    const row = (title: string) => ({ type: "row", title, action: title });
    const pick = (id: string) => ({ id, label: id, kind: "choice" });
    assert.equal(macLine(card({ body: [row("Deli"), row("Pho")], actions: [pick("Deli"), pick("Pho"), pick("Neither")] })),
      "Deli · Pho · Pick on iPhone, or reply here", "not Neither as if it were the only answer");
    const labels = ["7 PM only", "7 PM and a lookup", "Different end"].map((label, i) => ({ id: `${i}`, label, kind: "choice" }));
    assert.equal(macLine(card({ actions: labels })), "Answer on iPhone, or reply here");
  });

  test("a card with nothing to answer says where the rest is, if there's more", () => {
    assert.match(macLine(example("morning-brief")), / · More on iPhone$/);
    assert.equal(macLine(card({ body: [kv("Gate", "B12")], actions: [{ id: "m", label: "Map", kind: "local", url: "maps:?q=x" }] })), "Gate: B12");
  });

  test("every example gets one short line, open or closed", () => {
    const names = readdirSync(cards).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
    assert.ok(names.length > 10);
    for (const name of names) {
      const c = example(name);
      for (const line of [macLine(c), macLine(closedCard(c, "Done", false, 1).card)]) {
        assert.ok(line && [...line].length <= 86, `${name}: ${line}`);
        assert.doesNotMatch(line, /[\r\n\t]|undefined|NaN|\[object| {2}| · · /, name);
      }
    }
  });
});
