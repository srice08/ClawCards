// Card validation and packing, ported from examples/cardlib.py. The Python
// stays the reference; test/card.test.ts holds this file to it with the
// frozen wire fixtures in examples/tests/fixtures/golden/.

import { readFileSync } from "node:fs";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { pyShow, schemaErrors, type Schema } from "./schema.ts";

// Sizes the sender enforces (cardlib.py; the tests fail if they drift).
export const MAX_CARD_JSON = 24 * 1024; // bytes of JSON, before compression
export const MAX_URL = 7 * 1024; // imsg send-balloon refuses above 8 KiB
export const COMPRESS_ABOVE = 3 * 1024; // renderer v2+ only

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
// then fails the schema's `const`.
const pyStr = (x: unknown): string =>
  x === undefined || x === null ? "None" : typeof x === "boolean" ? (x ? "True" : "False") : typeof x === "string" ? x : pyShow(x);
const pyRepr = (x: unknown): string => (typeof x === "string" ? `'${x}'` : pyStr(x));

const schemas = new Map<string, Schema>();
export function loadSchema(v: unknown): Schema {
  const file = `card.v${pyStr(v)}.schema.json`;
  let schema = schemas.get(file);
  if (!schema) {
    try {
      if (!/^card\.v\w+\.schema\.json$/.test(file)) throw new Error("not a schema name");
      schema = readJson(`schema/${file}`) as Schema;
    } catch {
      throw new CardError(`no schema for card v${pyRepr(v)} (${file})`);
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
    }
  }
  actions.forEach((a, i) => {
    if (a.kind === "expand" && !(Array.isArray(card.expanded) && card.expanded.length)) {
      errors.push(`card.actions[${i}]: an expand action needs an 'expanded' view`);
    }
    if (a.kind === "local" && !LOCAL_SCHEMES.some((s) => String(a.url ?? "").startsWith(s))) {
      errors.push(`card.actions[${i}]: a local action needs a url starting ${LOCAL_SCHEMES.join(", ")}`);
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

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (isNode(value)) {
    // Python sorts keys by code point; compare that way, not by UTF-16 unit.
    const keys = Object.keys(value).sort((a, b) => {
      const x = Array.from(a, (c) => c.codePointAt(0)!);
      const y = Array.from(b, (c) => c.codePointAt(0)!);
      for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
      return x.length - y.length;
    });
    return Object.fromEntries(keys.map((k) => [k, sortKeys(value[k])]));
  }
  return value;
}

/**
 * The card's wire JSON, as Python's json.dumps(card, separators=(",", ":"),
 * sort_keys=True): sorted keys, no spaces, and everything outside printable
 * ASCII escaped as \uXXXX (astral characters as surrogate pairs).
 *
 * One known difference: JavaScript has no 1.0, so a whole-number float is
 * written 1 where Python writes 1.0. The app decodes both to the same Double.
 */
export function canonicalJson(card: unknown): string {
  return JSON.stringify(sortKeys(card)).replace(
    /[\u007f-￿]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * `data:,<base64 JSON>`, or raw DEFLATE for large cards that need renderer 2+
 * (as the app's CardCodec). Validates first: the app decodes leniently, so a
 * typo sent here would arrive as a silent hole.
 */
export function cardUrl(card: unknown): string {
  validateCard(card);
  const data = Buffer.from(canonicalJson(card), "utf8");
  if (data.length > MAX_CARD_JSON) {
    throw new CardError(`card JSON is ${data.length} bytes; the cap is ${MAX_CARD_JSON}`);
  }
  const minRenderer = typeof card.minRenderer === "number" ? card.minRenderer : 1;
  const url =
    data.length > COMPRESS_ABOVE && minRenderer >= 2
      ? DEFLATE + deflateRawSync(data, { level: 9 }).toString("base64")
      : PLAIN + data.toString("base64");
  if (url.length > MAX_URL) throw new CardError(`card URL is ${url.length} bytes; the cap is ${MAX_URL}`);
  return url;
}

/** The card in a card URL, or null when it isn't one. Throws on a corrupt payload. */
export function decodeCardUrl(url: string | null | undefined): Record<string, unknown> | null {
  if (!url) return null;
  let raw: Buffer;
  if (url.startsWith(DEFLATE)) {
    raw = inflateRawSync(Buffer.from(url.slice(DEFLATE.length).split("?")[0]!, "base64"));
  } else if (url.startsWith(PLAIN)) {
    raw = Buffer.from(url.slice(PLAIN.length).split("?")[0]!, "base64");
  } else {
    return null;
  }
  return JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
}
