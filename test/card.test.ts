// Holds src/card.ts to the reference implementation (examples/cardlib.py) and
// the frozen wire fixtures. Run: npm test
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import {
  canonicalJson, cardErrors, CardError, cardUrl, COMPRESS_ABOVE, decodeCardUrl, DEFLATE, FIELD_ROOM,
  largestAnswer, MAX_ANSWER_URL, MAX_CARD_JSON, MAX_DECODE_JSON, MAX_DECODE_URL, MAX_URL, PLAIN, renderer, type Card,
} from "../src/card.ts";

const root = new URL("../", import.meta.url);
const read = (rel: string) => readFileSync(new URL(rel, root), "utf8");
const CARDS = "examples/cards/";
const GOLDEN = "examples/tests/fixtures/golden/v2/";

const exampleCards = readdirSync(new URL(CARDS, root))
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => ({ name: f, card: JSON.parse(read(CARDS + f)) as Record<string, unknown> }));
const goldens = readdirSync(new URL(GOLDEN, root))
  .filter((f) => f.endsWith(".url"))
  .sort()
  .map((f) => ({ name: f, url: read(GOLDEN + f).trim() }));

type PyItem = { card: unknown } | { url: string } | { value: unknown };
type PyOut = { errors?: string[]; json?: string | null; json_int?: string | null; error?: string };

/**
 * Run the Python reference (examples/cardlib.py) on many items at once.
 * `card`: its validation errors, and its wire JSON when valid. `url`: the
 * card it decodes to. `value`: just the wire JSON. `json_int` is the wire
 * JSON with whole-number floats written as ints, which is what JavaScript
 * can produce (see pyNumber in src/card.ts).
 */
function python(items: PyItem[]): PyOut[] {
  const script = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
import cardlib

def ints(x):
    if isinstance(x, float) and x.is_integer(): return int(x)
    if isinstance(x, list): return [ints(v) for v in x]
    if isinstance(x, dict): return {k: ints(v) for k, v in x.items()}
    return x

dumps = lambda x: json.dumps(x, separators=(",", ":"), sort_keys=True)
out = []
for item in json.load(sys.stdin):
    try:
        if "url" in item:
            card = cardlib.decode_card_url(item["url"])
            out.append({"json": dumps(card), "json_int": dumps(ints(card))}); continue
        if "value" in item:
            out.append({"json": dumps(item["value"]), "json_int": dumps(ints(item["value"]))}); continue
        card = item["card"]
        if not isinstance(card, dict):
            out.append({"errors": ["card: expected a JSON object"], "json": None}); continue
        try:
            schema = cardlib.load_schema(card.get("v"))
        except (ValueError, TypeError) as e:
            out.append({"errors": ["card.v: " + str(e)], "json": None}); continue
        errors = cardlib.schema_errors(card, schema) or cardlib.rule_errors(card)
        out.append({"errors": errors, "json": dumps(card), "json_int": dumps(ints(card))})
    except Exception as e:
        out.append({"error": f"{type(e).__name__}: {e}"})
print(json.dumps(out))
`;
  const examples = new URL("examples/", root).pathname;
  const stdout = execFileSync("python3", ["-I", "-c", script, examples], {
    input: JSON.stringify(items),
    env: { ...process.env, CLAWCARDS_BALLOON: "" },
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(stdout.toString());
}

/** Python's wire JSON for a result, failing with Python's own error if it had one. */
function refJson(ref: PyOut | undefined, label: string): string {
  assert.ok(ref, `${label}: no result from Python`);
  assert.equal(ref.error, undefined, `${label}: Python failed: ${ref.error}`);
  return ref.json_int!;
}

/** The JSON text inside a compressed card URL. */
const inflate = (url: string) => inflateRawSync(Buffer.from(url.slice(DEFLATE.length), "base64")).toString("utf8");

describe("limits", () => {
  test("match cardlib.py", () => {
    const py = read("examples/cardlib.py");
    const constant = (name: string) => {
      const m = py.match(new RegExp(`^${name} = (\\d+)(?: \\* (\\d+))?`, "m"));
      assert.ok(m, `${name} not found in cardlib.py`);
      return Number(m[1]) * Number(m[2] ?? 1);
    };
    assert.equal(MAX_CARD_JSON, constant("MAX_CARD_JSON"));
    assert.equal(MAX_URL, constant("MAX_URL"));
    assert.equal(COMPRESS_ABOVE, constant("COMPRESS_ABOVE"));
    assert.equal(MAX_ANSWER_URL, constant("MAX_ANSWER_URL"));
    assert.equal(FIELD_ROOM, constant("FIELD_ROOM"));
    assert.ok(py.includes("MAX_DECODE_URL = 4 * MAX_URL") && py.includes("MAX_DECODE_JSON = 2 * MAX_CARD_JSON"));
    assert.equal(MAX_DECODE_URL, 4 * MAX_URL);
    assert.equal(MAX_DECODE_JSON, 2 * MAX_CARD_JSON);
    assert.ok(py.includes(`PLAIN = "${PLAIN}"`) && py.includes(`DEFLATE = "${DEFLATE}"`));
  });

  test("openable schemes come from renderer.json", () => {
    const card = { ...exampleCards[0]!.card, actions: [{ id: "go", label: "Go", kind: "local", url: "ftp://x" }] };
    assert.deepEqual(cardErrors(card), [
      `card.actions[0]: a local action needs a url starting ${renderer.openableSchemes.map((s) => s + ":").join(", ")}`,
    ]);
  });
});

describe("golden wire fixtures", () => {
  test("there are enough of them", () => assert.ok(goldens.length >= 30));

  for (const { name, url } of goldens) {
    const card = decodeCardUrl(url)!;
    const sent = !name.endsWith(".answered.url") && !name.endsWith(".swift.url");

    test(`${name} decodes`, () => {
      assert.equal(card.v, 2);
      assert.ok(card.summary && card.body);
      assert.equal("result" in card, name.endsWith(".answered.url"));
    });

    if (sent) {
      // Cards this sender produced: packing again must give the same wire
      // JSON, and a plain URL the same bytes. Compressed bytes depend on the
      // zlib build (Node on Linux x64 differs from macOS), and any valid
      // DEFLATE stream decodes the same, so for those the JSON inside is
      // the contract; see the next describe block.
      test(`${name} packs to the same wire JSON`, () => {
        const [ref] = python([{ url }]);
        const json = refJson(ref, name);
        assert.equal(canonicalJson(card), json);
        const again = cardUrl(card);
        // Python's 1.0 is a byte longer than our 1, so near the threshold
        // only cards without whole-number floats must compress alike.
        if (ref!.json === json) {
          assert.equal(again.startsWith(DEFLATE), url.startsWith(DEFLATE), "compressed exactly when Python compressed");
        }
        if (again.startsWith(DEFLATE)) {
          assert.equal(inflate(again), json);
        } else if (ref!.json === json) {
          // Byte for byte, unless Python wrote a whole-number float (1.0),
          // which JavaScript can't; then only that differs (checked above).
          assert.equal(again, url);
        }
      });
    } else {
      test(`${name} matches its schema`, () => {
        const { result: _, ...asSent } = card;
        assert.deepEqual(cardErrors(asSent), []);
      });
    }
  }

});

describe("compressed cards cross-decode with Python", () => {
  // Every example card big enough to compress, plus the compressed goldens.
  const synthetic = {
    name: "synthetic large card",
    card: {
      v: 2, minRenderer: 2, id: "big-1", summary: "Trip: Lisbon · 4 days", footer: "Agent · Travel",
      body: [
        { type: "header", icon: "airplane", title: "Lisbon ✈︎", subtitle: "Café, Ponte 25 de Abril 🦞" },
        { type: "ring", value: 0.375, label: "Packed", sublabel: "3 of 8 bags" },
        { type: "progress", value: 1e-7, label: "Check-in" },
        { type: "progress", value: 0.1 + 0.2, label: "Float noise" },
      ],
      expanded: Array.from({ length: 40 }, (_, i) => ({
        type: "kv", key: `Day ${i + 1} · día`, value: `${(i * 1.25 + 0.1).toFixed(2)} km, ${i % 3 ? "tranquilo" : "cheio"} ✓`,
      })),
      actions: [{ id: "ok", label: "Looks good", kind: "confirm" }, { id: "more", label: "Details", kind: "expand" }],
    } as Record<string, unknown>,
  };
  const big = exampleCards
    .map(({ name, card }) => ({ name, card }))
    .concat([synthetic])
    .concat(goldens.filter((g) => g.url.startsWith(DEFLATE) && !/\.(answered|swift)\.url$/.test(g.name))
      .map((g) => ({ name: g.name, card: decodeCardUrl(g.url)! })))
    .filter(({ card }) => cardUrl(card).startsWith(DEFLATE));

  test("there are compressed cards to check", () => assert.ok(big.length >= 3, `only ${big.length}`));

  test("Python decodes what Node compresses to the same JSON", () => {
    const urls = big.map(({ card }) => cardUrl(card));
    const ref = python(urls.map((url) => ({ url })));
    big.forEach(({ name, card }, i) => assert.equal(refJson(ref[i], name), canonicalJson(card), name));
  });

  test("Node and Python decode every compressed golden (Python's and the app's) alike", () => {
    const compressed = goldens.filter((g) => g.url.startsWith(DEFLATE));
    assert.ok(compressed.length >= 2);
    const ref = python(compressed.map((g) => ({ url: g.url })));
    compressed.forEach((g, i) => assert.equal(canonicalJson(decodeCardUrl(g.url)), refJson(ref[i], g.name), g.name));
  });
});

describe("example cards", () => {
  test("there are enough of them", () => assert.ok(exampleCards.length >= 20));
  for (const { name, card } of exampleCards) {
    test(`${name} is valid and round-trips`, () => {
      assert.deepEqual(cardErrors(card), []);
      assert.deepEqual(decodeCardUrl(cardUrl(card)), card);
    });
  }
});

describe("the same verdict as cardlib.py", () => {
  // Every example card, broken in every way a typo can break it: each field
  // dropped, given the wrong type, given a misspelled key; plus rule breaks.
  function* mutations(card: Record<string, unknown>): Generator<unknown> {
    const clone = () => structuredClone(card);
    function* paths(value: unknown, path: (string | number)[]): Generator<(string | number)[]> {
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) yield* paths(value[i], [...path, i]);
      } else if (value && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) {
          yield [...path, k];
          yield* paths(v, [...path, k]);
        }
      }
    }
    const at = (obj: unknown, path: (string | number)[]) => {
      const parent = path.slice(0, -1).reduce((o: any, k) => o[k], obj) as Record<string | number, unknown>;
      return { parent, key: path[path.length - 1]! };
    };
    for (const path of paths(card, [])) {
      const drop = clone();
      const a = at(drop, path);
      delete a.parent[a.key];
      yield drop;

      const wrong = clone();
      const b = at(wrong, path);
      const v = b.parent[b.key];
      b.parent[b.key] = typeof v === "string" ? 7 : typeof v === "number" ? "seven" : typeof v === "boolean" ? "yes" : "x";
      yield wrong;

      const typo = clone();
      const c = at(typo, path);
      c.parent[`${String(c.key)}x`] = c.parent[c.key];
      delete c.parent[c.key];
      yield typo;
    }
    yield { ...clone(), tint: "#12345G" };
    yield { ...clone(), tint: "#12AB34\n" };
    yield { ...clone(), v: 9 };
    yield { ...clone(), v: "2" };
    yield { ...clone(), result: { actionId: "x" } };
    yield { ...clone(), actions: [{ id: "a", label: "A", kind: "confirm" }, { id: "a", label: "B", kind: "confirm" }] };
    yield { ...clone(), actions: [{ id: "e", label: "More", kind: "expand" }], expanded: [] };
    for (const destructive of [true, false, undefined]) {
      for (const kind of ["confirm", "choice", "submit", "local", "expand"]) {
        yield { ...clone(), actions: [{ id: "a", label: "A", kind, consequence: "Ends it.", ...(destructive === undefined ? {} : { destructive }) }] };
      }
    }
    yield { ...clone(), actions: [{ id: "a", label: "A", kind: "confirm", destructive: true, consequence: "" }] };
    yield { ...clone(), body: [{ type: "row", title: "t", action: "nope" }] };
    for (const names of [["Fri, 7 PM", "Sat"], ["A", "A", "B", "A"], ["", "A", ""], [",", "é \"x\"", "é \"x\""], ["Fri 7 PM", "Fri 8 PM"]]) {
      yield { ...clone(), body: [{ type: "chips", name: "when", options: names, multi: true }] };
      yield { ...clone(), body: [{ type: "tabs", tabs: [{ title: "T", children: [{ type: "choice", name: "when", options: names }] }] }] };
      yield { ...clone(), expanded: [{ type: "section", children: [{ type: "checklist", name: "to do", items: names.map((id) => ({ id, label: "x, y" })) }] }] };
    }
    yield { ...clone(), body: [{ type: "text", text: "héllo wörld · 🦞 \u007f" }] };
    yield [];
    yield "card";
  }

  test("options and item ids that an answer can't tell apart are refused, in either view", () => {
    const base = { v: 2, minRenderer: 2, id: "x", summary: "s", body: [{ type: "divider" }], actions: [] };
    const chips = (options: string[], multi = false) => ({ ...base, body: [{ type: "chips", name: "when", options, multi }] });
    const comma = 'card.body: chips "when": option "Fri, 7 PM" has a comma, which separates picks in the answer; write it without one';
    assert.deepEqual(cardErrors(chips(["Fri, 7 PM", "Sat 8 PM"], true)), [comma]);
    assert.deepEqual(cardErrors(chips(["Fri, 7 PM", "Sat 8 PM"])), [comma], "one pick too: apps already installed split it");
    assert.deepEqual(cardErrors(chips(["A", "B", "A"])), ['card.body: chips "when": option "A" is there more than once']);
    assert.deepEqual(cardErrors(chips(["", "B"])), ['card.body: chips "when" has an empty option']);
    assert.deepEqual(cardErrors(chips(["Fri 7 PM", "Fri 8 PM"], true)), []);
    const list = (id: string) => ({ ...base, expanded: [{ type: "checklist", name: "todo", items: [{ id, label: "Milk, eggs" }, { id: "b", label: "B" }] }] });
    assert.deepEqual(cardErrors(list("a,b")), ['card.expanded: checklist "todo": item id "a,b" has a comma, which separates picks in the answer; write it without one']);
    assert.deepEqual(cardErrors(list("b")), ['card.expanded: checklist "todo": item id "b" is there more than once']);
    assert.deepEqual(cardErrors(list("a")), [], "a label may have commas: only ids come back");
  });

  test("on hundreds of broken cards", () => {
    const cases = exampleCards.flatMap(({ card }) => [...mutations(card)]);
    assert.ok(cases.length > 500, `only ${cases.length} cases`);
    const reference = python(cases.map((card) => ({ card })));
    let compared = 0;
    cases.forEach((card, i) => {
      const ours = cardErrors(card);
      const theirs = reference[i]!;
      assert.deepEqual(ours, theirs.errors, `case ${i}: ${JSON.stringify(card).slice(0, 200)}`);
      if (ours.length === 0) {
        assert.equal(canonicalJson(card), theirs.json_int, `case ${i} serializes differently`);
      }
      compared++;
    });
    assert.equal(compared, cases.length);
  });
});

describe("serialization matches Python's json.dumps", () => {
  test("on keys and numbers JavaScript orders or formats its own way", () => {
    const values: unknown[] = [
      { "10": "a", "9": "b", "b": 1, "a": 2, "é": 3, "z": 4, "🦞": 5, "\uff5e": 6 },
      [1e-7, 1.5e-5, 0.0001, 0.00012, 1e16, 1.5e16, 1e21, 123456789.125, -2.5e-9, 0.1, 1 / 3, 1e300],
      [0, -0, 7, -7, 2 ** 53 - 1, 1e20],
      ["tab\t", "nl\n", "del\u007f", "nul\u0000", "quote\"", "back\\", "astral 🦞", "lone \ud800"],
      { nested: { "2": [true, false, null], "1": {} } },
    ];
    const ref = python(values.map((value) => ({ value })));
    values.forEach((v, i) => assert.equal(canonicalJson(v), ref[i]!.json_int, JSON.stringify(v)));
  });

  test("NaN and Infinity are refused, not written as null", () => {
    assert.throws(() => canonicalJson({ x: Number.NaN }), CardError);
    assert.throws(() => canonicalJson([Infinity]), CardError);
  });
});

describe("decoding untrusted URLs", () => {
  const bomb = (bytes: number) => DEFLATE + deflateRawSync(Buffer.alloc(bytes, 32)).toString("base64");

  test("a payload that inflates past the cap is refused, here and in Python", () => {
    const url = bomb(MAX_DECODE_JSON + 1);
    assert.ok(url.length < MAX_DECODE_URL, "the bomb itself is small");
    assert.throws(() => decodeCardUrl(url), /inflates past/);
    assert.match(python([{ url }])[0]!.error!, /ValueError: card JSON inflates past/);
  });

  test("an oversized URL is refused before decoding", () => {
    const url = PLAIN + "A".repeat(MAX_DECODE_URL);
    assert.throws(() => decodeCardUrl(url), /decoding stops at/);
    assert.match(python([{ url }])[0]!.error!, /decoding stops at/);
  });

  test("an answered card a little over the send cap still decodes", () => {
    const text = "x".repeat(MAX_CARD_JSON + 1000);
    const url = DEFLATE + deflateRawSync(Buffer.from(JSON.stringify({ v: 2, text }))).toString("base64");
    assert.equal(decodeCardUrl(url)!.text, text);
  });
});

describe("size limits", () => {
  const base = { v: 2, id: "x", summary: "s", actions: [] };

  test("renderer 1 cards are never compressed, so 6 KB of text is refused", () => {
    const v1 = { ...base, minRenderer: 1, body: [{ type: "text", text: "x".repeat(6000) }] };
    assert.throws(() => cardUrl(v1), (e: unknown) => e instanceof CardError && /card URL is \d+ bytes/.test(e.message));
  });

  test("the same card compresses under renderer 2", () => {
    const v2 = { ...base, minRenderer: 2, body: [{ type: "text", text: "x".repeat(6000) }] };
    assert.ok(cardUrl(v2).startsWith(DEFLATE));
  });

  test("leaves room for the biggest answer, as cardlib.py does", () => {
    const text = (n: number) => ({ type: "text", text: "x".repeat(n) });
    const ok = { id: "ok", label: "OK", kind: "submit", value: "the-value" };
    const form = [
      { type: "field", name: "note", label: "Note" }, { type: "toggle", name: "t" },
      { type: "chips", name: "many", options: ["one", "two", "three"], multi: true }, { type: "choice", name: "one", options: ["a", "longest"] },
      { type: "section", children: [{ type: "checklist", name: "list", items: [{ id: "a", label: "A" }, { id: "b/c", label: "B" }] }] },
    ];
    const cards = [
      { ...base, minRenderer: 1, body: [text(3300)], actions: [ok] },
      { ...base, minRenderer: 1, body: [text(3300)], actions: [{ id: "go", label: "Go", kind: "local", url: "https://example.com" }] },
      { ...base, minRenderer: 1, body: [text(2700), ...form], actions: [ok] },
      { ...base, minRenderer: 2, body: [text(2700)], expanded: form, actions: [ok, { id: "more", label: "More", kind: "expand" }] },
      { ...base, minRenderer: 2, body: [text(24_360)], actions: [ok] },
      { ...base, minRenderer: 1, body: [{ type: "ring", value: 0.6, label: "a/b" }, { type: "chart", points: [{ label: "x", value: 19.99 }, { label: "y", value: 0.5 }, { label: "z", value: 3 }] }], actions: [ok] },
      // The biggest option is the one that takes the most bytes, not the longest to look at.
      { ...base, minRenderer: 1, body: [{ type: "chips", name: "c", options: ["ten letters", "🦞🦞🦞🦞", "éééééé"] }], actions: [ok, { id: "🦞🦞", label: "x", kind: "confirm" }, { id: "abc", label: "x", kind: "confirm" }] },
    ] as unknown as Card[];
    const script = "import json,sys; sys.path.insert(0, sys.argv[1]); import cardlib; print(json.dumps([cardlib.largest_answer(c) for c in json.load(sys.stdin)]))";
    const theirs = JSON.parse(execFileSync("python3", ["-I", "-c", script, new URL("examples/", root).pathname], { input: JSON.stringify(cards) }).toString()) as ([number, number] | null)[];
    cards.forEach((c, i) => {
      const ours = largestAnswer(c);
      assert.equal(ours?.json, theirs[i]?.[0], `card ${i}`);
      // Compressed sizes differ a little between zlib builds.
      if (ours) assert.ok(Math.abs(ours.url - theirs[i]![1]) <= 40, `card ${i}: ${ours.url} and ${theirs[i]![1]}`);
    });
    // The app writes 0.6 as 0.59999999999999998, 19.99 as 19.989999999999998, and a/b as a\\/b.
    const plain = canonicalJson({ ...cards[5], result: { actionId: "ok", value: "the-value", values: {}, renderer: 2, at: 1796025600.123456 } });
    assert.equal(largestAnswer(cards[5]!)!.json - plain.length, 16 + 13 + 1);
    const picked = canonicalJson({ ...cards[6], result: { actionId: "🦞🦞", value: "the-value", values: { c: "🦞🦞🦞🦞" }, renderer: 2, at: 1796025600.123456 } });
    assert.equal(largestAnswer(cards[6]!)!.json, picked.length);
    assert.throws(() => cardUrl(cards[2]), /an answer to this card could be \d+ bytes; a phone can send back 5000/, "it fits as sent, not answered");
    assert.ok(cardUrl({ ...cards[2], body: [text(2700)] }), "without the inputs it does");
    assert.ok(cardUrl({ ...cards[2], minRenderer: 2 }), "and compressed it does");
    assert.throws(() => cardUrl(cards[4]), /an answer to this card could be \d+ bytes of JSON; a phone can send back 24576/);
    assert.ok(cardUrl(cards[1]), "nothing to answer, so no room needed");
  });

  test("anything over the JSON cap is refused before compression", () => {
    const huge = { ...base, minRenderer: 2, body: [{ type: "text", text: "x".repeat(30000) }] };
    assert.throws(() => cardUrl(huge), /card JSON is \d+ bytes; the cap is 24576/);
  });

  test("errors list every problem; the message shows the first five", () => {
    const bad = { ...base, body: Array.from({ length: 8 }, () => ({ type: "rwo" })) };
    assert.throws(() => cardUrl(bad), (e: unknown) => {
      assert.ok(e instanceof CardError);
      assert.ok(e.errors.length > 5);
      assert.ok(e.message.endsWith(`(and ${e.errors.length - 5} more)`));
      assert.equal(e.message.split("\n").length, 6);
      return true;
    });
  });
});

test("decodeCardUrl ignores what isn't a card URL", () => {
  assert.equal(decodeCardUrl(""), null);
  assert.equal(decodeCardUrl("https://example.com"), null);
});
