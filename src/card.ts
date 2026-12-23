// Card validation and packing, ported from examples/cardlib.py. The Python
// stays the reference; test/card.test.ts holds this file to it with the
// frozen wire fixtures in examples/tests/fixtures/golden/.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { pyShow, schemaErrors, type Schema } from "./schema.ts";

// Sizes the sender enforces (cardlib.py; the tests fail if they drift).
export const MAX_CARD_JSON = 24 * 1024; // bytes of JSON, before compression
export const MAX_URL = 7 * 1024; // imsg send-balloon refuses above 8 KiB
export const COMPRESS_ABOVE = 3 * 1024; // renderer v2+ only
/**
 * The longest URL a phone can answer with. An answer is the whole card plus a
 * `result`, sent by the app through Messages, whose limit (MSMessage.url,
 * 5,000 characters) is lower than imsg's.
 */
export const MAX_ANSWER_URL = 5000;
/** Room left for what someone types into each text field. */
export const FIELD_ROOM = 500;

export const PLAIN = "data:,";
export const DEFLATE = "data:application/vnd.lobster.card+deflate;base64,";

// schema/ and renderer.json sit one level above both src/ and dist/.
const PACKAGE_ROOT = new URL("../", import.meta.url);
const readJson = (relative: string): unknown =>
  JSON.parse(readFileSync(new URL(relative, PACKAGE_ROOT), "utf8"));

/** Facts the app owns (renderer.json). */
export const renderer = readJson("renderer.json") as {
  rendererVersion: number;
  bubble: { widths: number[]; maxHeight: number };
  threadActionLimit: number;
  openableSchemes: string[];
};
const LOCAL_SCHEMES = renderer.openableSchemes.map((s) => `${s}:`);

export type Card = Record<string, unknown> & { v: number; id: string; summary: string };

export class CardError extends Error {
  readonly errors: string[];
  constructor(message: string, errors: string[] = []) {
    super(message);
    this.name = "CardError";
    this.errors = errors;
  }
}

// Python's str() and repr() of a JSON value, so a bad `v` reads the same
// either side. Like cardlib, the file is found by str(v): "2" finds v2 and
// then fails the schema's `const`. Exact for the `v`s an agent plausibly
// sends (missing, null, integers, simple strings, booleans); objects and
// strings with quotes are shown in JSON form, not Python's.
const pyStr = (x: unknown): string =>
  x === undefined || x === null ? "None" : typeof x === "boolean" ? (x ? "True" : "False") : typeof x === "string" ? x : pyShow(x);
const pyRepr = (x: unknown): string => (typeof x === "string" ? `'${x}'` : pyStr(x));

const schemas = new Map<string, Schema>();
export function loadSchema(v: unknown): Schema {
  const file = `card.v${pyStr(v)}.schema.json`;
  let schema = schemas.get(file);
  if (!schema) {
    const missing = () => new CardError(`no schema for card v${pyRepr(v)} (${file})`);
    if (!/^card\.v\w+\.schema\.json$/.test(file)) throw missing();
    try {
      schema = readJson(`schema/${file}`) as Schema;
    } catch (e) {
      // Only a missing file means an unknown version; anything else is a
      // packaging bug and should say so.
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw missing();
      throw new Error(`can't load schema/${file}: ${(e as Error).message}`, { cause: e });
    }
    schemas.set(file, schema);
  }
  return schema;
}

type Node = Record<string, unknown>;
const isNode = (x: unknown): x is Node => typeof x === "object" && x !== null && !Array.isArray(x);

function* walkNodes(nodes: unknown): Generator<Node> {
  if (!Array.isArray(nodes)) return;
  for (const node of nodes) {
    if (!isNode(node)) continue;
    yield node;
    yield* walkNodes(node.children);
    for (const tab of Array.isArray(node.tabs) ? node.tabs : []) {
      if (isNode(tab)) yield* walkNodes(tab.children);
    }
  }
}

/**
 * What's wrong with the names a chips, choice or checklist node sends back.
 * An answer holds the ones picked in one string, joined by commas: a comma in
 * one splits it in two, an empty one reads as nothing picked, and two the same
 * can't be told apart.
 */
function pickErrors(node: Node): string[] {
  const list = node.type === "checklist";
  if (!list && node.type !== "chips" && node.type !== "choice") return [];
  const what = list ? "item id" : "option";
  const all = list ? (Array.isArray(node.items) ? node.items : []).filter(isNode).map((i) => i.id) : Array.isArray(node.options) ? node.options : [];
  const names = all.filter((n) => typeof n === "string");
  const where = `${node.type} ${JSON.stringify(node.name)}`;
  const errors = names.includes("") ? [`${where} has an empty ${what}`] : [];
  for (const n of new Set(names)) {
    if (n.includes(",")) errors.push(`${where}: ${what} ${JSON.stringify(n)} has a comma, which separates picks in the answer; write it without one`);
    if (n && names.indexOf(n) !== names.lastIndexOf(n)) errors.push(`${where}: ${what} ${JSON.stringify(n)} is there more than once`);
  }
  return errors;
}

/** Errors the schema can't express: references between fields (docs/cards.md). */
export function ruleErrors(card: Node): string[] {
  const actions = (Array.isArray(card.actions) ? card.actions : []).filter(isNode);
  const ids = actions.map((a) => a.id);
  const dupes = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))].map(String).sort();
  const errors = dupes.map((id) => `card.actions: duplicate action id '${id}'`);
  for (const where of ["body", "expanded"]) {
    for (const node of walkNodes(card[where])) {
      if ((node.type === "row" || node.type === "button") && "action" in node && !ids.includes(node.action)) {
        errors.push(`card.${where}: ${node.type} names action '${String(node.action)}', which the card doesn't have`);
      }
      errors.push(...pickErrors(node).map((e) => `card.${where}: ${e}`));
    }
  }
  actions.forEach((a, i) => {
    if (a.kind === "expand" && !(Array.isArray(card.expanded) && card.expanded.length)) {
      errors.push(`card.actions[${i}]: an expand action needs an 'expanded' view`);
    }
    if (a.kind === "local" && !LOCAL_SCHEMES.some((s) => String(a.url ?? "").startsWith(s))) {
      errors.push(`card.actions[${i}]: a local action needs a url starting ${LOCAL_SCHEMES.join(", ")}`);
    }
    if ("consequence" in a && !(a.destructive === true && ["confirm", "choice", "submit"].includes(String(a.kind)))) {
      errors.push(`card.actions[${i}]: 'consequence' shows only on a destructive confirm, choice or submit action`);
    }
  });
  if ("result" in card) errors.push("card: 'result' is set by the phone when someone answers; don't send it");
  return errors;
}

/** Every problem with `card`, each as "<path>: <problem>"; empty when it's sendable. */
export function cardErrors(card: unknown): string[] {
  if (!isNode(card)) return ["card: expected a JSON object"];
  let schema: Schema;
  try {
    schema = loadSchema(card.v);
  } catch (e) {
    return [`card.v: ${(e as Error).message}`];
  }
  const errors = schemaErrors(card, schema);
  return errors.length ? errors : ruleErrors(card);
}

/** Throw a CardError unless `card` matches its schema and the rules between its fields. */
export function validateCard(card: unknown): asserts card is Card {
  const errors = cardErrors(card);
  if (errors.length) {
    const more = errors.length > 5 ? ` (and ${errors.length - 5} more)` : "";
    throw new CardError(`card does not match its schema:\n  ${errors.slice(0, 5).join("\n  ")}${more}`, errors);
  }
}

/** Python's order for sort_keys: by code point, not by UTF-16 unit. */
function byCodePoint(a: string, b: string): number {
  const x = Array.from(a, (c) => c.codePointAt(0)!);
  const y = Array.from(b, (c) => c.codePointAt(0)!);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return x.length - y.length;
}

/** A JSON string, escaped as Python's ensure_ascii: \uXXXX outside printable ASCII. */
const pyString = (s: string) =>
  JSON.stringify(s).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/**
 * A number as Python's json.dumps writes it. Every whole number is written
 * as an int (JSON can't tell 1 from 1.0 once parsed, so Python's 1.0 becomes
 * 1 and its 1e+16 becomes 10000000000000000; the app decodes both to the
 * same Double). Fractions use Python's float
 * repr: the shortest round-tripping digits, in exponent form below 1e-4 or
 * from 1e16 up, with a signed two-digit exponent (1e-07, 1.5e+16).
 */
function pyNumber(x: number): string {
  if (!Number.isFinite(x)) throw new CardError(`card: ${x} is not a JSON number`);
  if (Number.isInteger(x)) return BigInt(x).toString(); // exact digits, never 1e+21; -0 is 0
  const [mantissa, exp] = x.toExponential().split("e") as [string, string];
  const e = Number(exp);
  if (e < -4 || e >= 16) {
    return `${mantissa}e${e < 0 ? "-" : "+"}${String(Math.abs(e)).padStart(2, "0")}`;
  }
  return String(x); // JavaScript's positional form matches Python's in this range
}

function pyJson(value: unknown, number = pyNumber): string {
  if (value === null) return "null";
  if (typeof value === "string") return pyString(value);
  if (typeof value === "number") return number(value);
  if (typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map((v) => pyJson(v, number)).join(",")}]`;
  if (isNode(value)) {
    // Written straight from the sorted keys: rebuilding an object would put
    // integer-like keys ("9", "10") first in numeric order, whatever we sorted.
    return `{${Object.keys(value).sort(byCodePoint).map((k) => `${pyString(k)}:${pyJson(value[k], number)}`).join(",")}}`;
  }
  throw new CardError(`card: ${typeof value} is not a JSON value`);
}

/**
 * The card's wire JSON, as Python's json.dumps(card, separators=(",", ":"),
 * sort_keys=True): sorted keys, no spaces, everything outside printable ASCII
 * escaped as \uXXXX (astral characters as surrogate pairs), numbers as
 * pyNumber describes.
 */
export function canonicalJson(card: unknown): string {
  return pyJson(card);
}

/**
 * `data:,<base64 JSON>`, or raw DEFLATE for large cards that need renderer 2+
 * (as the app's CardCodec). Validates first: the app decodes leniently, so a
 * typo sent here would arrive as a silent hole.
 */
export function cardUrl(card: unknown): string {
  validateCard(card);
  const url = encode(card);
  const answer = largestAnswer(card);
  if (answer && answer.json > MAX_CARD_JSON) {
    throw new CardError(`an answer to this card could be ${answer.json} bytes of JSON; a phone can send back ${MAX_CARD_JSON}`);
  }
  if (answer && answer.url > MAX_ANSWER_URL) {
    throw new CardError(`an answer to this card could be ${answer.url} bytes; a phone can send back ${MAX_ANSWER_URL}`);
  }
  return url;
}

/** Text of `n` characters that barely compresses, as the worst anyone types. */
const noise = (seed: string, n: number) => {
  const parts = Array.from({ length: Math.floor(n / 32) + 1 }, (_, i) => createHash("sha256").update(`${seed}:${i}`).digest());
  return Buffer.concat(parts).toString("base64").slice(0, n);
};

/**
 * The size of the biggest answer the app could send to `card`, or null when
 * nothing in it can be answered: the longest action, every option picked, and
 * FIELD_ROOM characters in each field. The app writes the card's JSON back
 * longer than ours in two ways, counted here: `/` as `\/`, and fractions with
 * 17 digits (0.6 as 0.59999999999999998). iOS compresses up to 1% worse than
 * zlib's best, so a compressed one gets 2%.
 */
export function largestAnswer(card: Card): { json: number; url: number } | null {
  const actions = (card.actions as Node[]).filter((a) => ["confirm", "choice", "submit"].includes(String(a.kind)));
  if (!actions.length) return null;
  // By its size as written, as cardlib does: an emoji takes more room than a letter.
  const longest = (all: unknown[]) => all.map((x) => String(x ?? "")).reduce((a, b) => (pyString(b).length > pyString(a).length ? b : a), "");
  const values: Record<string, string> = {};
  for (const node of [...walkNodes(card.body), ...walkNodes(card.expanded)]) {
    const name = String(node.name);
    if (node.type === "chips" || node.type === "choice") {
      const options = node.options as string[];
      values[name] = node.multi === true ? options.join(",") : longest(options);
    } else if (node.type === "checklist") {
      values[name] = (node.items as Node[]).map((i) => i.id).join(",");
    } else if (node.type === "toggle") {
      values[name] = "false";
    } else if (node.type === "field") {
      values[name] = noise(name, FIELD_ROOM);
    }
  }
  const result = { actionId: longest(actions.map((a) => a.id)), value: longest(actions.map((a) => a.value)), values, renderer: renderer.rendererVersion, at: 1796025600.123456 };
  const digits17 = (x: number) => (Number.isInteger(x) ? pyNumber(x) : x.toPrecision(17).replace(/0+$/, ""));
  const data = Buffer.from(pyJson({ ...card, result }, digits17).replaceAll("/", "\\/"), "utf8");
  const url = packed(data, card);
  return { json: data.length, url: url.startsWith(DEFLATE) ? Math.ceil(url.length * 1.02) : url.length };
}

/** The id of the action a closed card shows as its answer. */
export const OUTCOME_ID = "clawcards-outcome";

/**
 * A card as it was sent, closed: the app draws an answered card with the
 * answer in place of its buttons, so this one is "answered" with a label of
 * ours ("Approved"). Its own actions stay, for the rows that name them, and the
 * one that was tapped carries the label, so the app still ticks its row. No
 * `exp`: a closed card doesn't expire. Returns the card and its URL.
 */
export function closedCard(sent: Card, label: string, bad: boolean, at: number, tapped?: string): { card: Card; url: string } {
  const { exp: _, ...rest } = sent as Card & { exp?: number };
  const actions = (rest.actions as Node[]).filter((a) => a.id !== OUTCOME_ID);
  const id = actions.some((a) => a.id === tapped) ? tapped! : OUTCOME_ID;
  const shown = { id, label, kind: "confirm", ...(bad ? { destructive: true } : {}) };
  const card = {
    ...rest,
    actions: id === OUTCOME_ID ? [...actions, shown] : actions.map((a) => (a.id === id ? shown : a)),
  } as unknown as Card;
  validateCard(card);
  const renderer = typeof card.minRenderer === "number" ? card.minRenderer : 1;
  const answered = { ...card, result: { actionId: id, renderer, at: Math.floor(at) } } as unknown as Card;
  return { card: answered, url: encode(answered) };
}

function packed(data: Buffer, card: Card): string {
  const minRenderer = typeof card.minRenderer === "number" ? card.minRenderer : 1;
  return data.length > COMPRESS_ABOVE && minRenderer >= 2
    ? DEFLATE + deflateRawSync(data, { level: 9 }).toString("base64")
    : PLAIN + data.toString("base64");
}

function encode(card: Card): string {
  const data = Buffer.from(canonicalJson(card), "utf8");
  if (data.length > MAX_CARD_JSON) {
    throw new CardError(`card JSON is ${data.length} bytes; the cap is ${MAX_CARD_JSON}`);
  }
  const url = packed(data, card);
  if (url.length > MAX_URL) throw new CardError(`card URL is ${url.length} bytes; the cap is ${MAX_URL}`);
  return url;
}

// Decoding reads URLs other people send (answers, read from chat.db), so it
// has hard caps. An answer is the sent card plus a `result`, so it may run a
// little over what the sender allows; these leave room without letting a
// small compressed payload expand into gigabytes.
export const MAX_DECODE_URL = 4 * MAX_URL;
export const MAX_DECODE_JSON = 2 * MAX_CARD_JSON;

/**
 * The card in a card URL, or null when it isn't one. Throws on a corrupt
 * payload, or one over MAX_DECODE_URL / MAX_DECODE_JSON.
 */
export function decodeCardUrl(url: string | null | undefined): Record<string, unknown> | null {
  if (!url) return null;
  if (url.length > MAX_DECODE_URL) {
    throw new CardError(`card URL is ${url.length} bytes; decoding stops at ${MAX_DECODE_URL}`);
  }
  let raw: Buffer;
  if (url.startsWith(DEFLATE)) {
    try {
      raw = inflateRawSync(Buffer.from(url.slice(DEFLATE.length).split("?")[0]!, "base64"), {
        maxOutputLength: MAX_DECODE_JSON,
      });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
        throw new CardError(`card JSON inflates past ${MAX_DECODE_JSON} bytes; refused`);
      }
      throw e;
    }
  } else if (url.startsWith(PLAIN)) {
    raw = Buffer.from(url.slice(PLAIN.length).split("?")[0]!, "base64");
  } else {
    return null;
  }
  return JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
}
