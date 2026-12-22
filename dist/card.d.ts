import { type Schema } from "./schema.ts";
export declare const MAX_CARD_JSON: number;
export declare const MAX_URL: number;
export declare const COMPRESS_ABOVE: number;
export declare const PLAIN = "data:,";
export declare const DEFLATE = "data:application/vnd.lobster.card+deflate;base64,";
/** Facts the app owns (renderer.json). */
export declare const renderer: {
    rendererVersion: number;
    bubble: {
        widths: number[];
        maxHeight: number;
    };
    threadActionLimit: number;
    openableSchemes: string[];
};
export type Card = Record<string, unknown> & {
    v: number;
    id: string;
    summary: string;
};
export declare class CardError extends Error {
    readonly errors: string[];
    constructor(message: string, errors?: string[]);
}
export declare function loadSchema(v: unknown): Schema;
type Node = Record<string, unknown>;
/** Errors the schema can't express: references between fields (docs/cards.md). */
export declare function ruleErrors(card: Node): string[];
/** Every problem with `card`, each as "<path>: <problem>"; empty when it's sendable. */
export declare function cardErrors(card: unknown): string[];
/** Throw a CardError unless `card` matches its schema and the rules between its fields. */
export declare function validateCard(card: unknown): asserts card is Card;
/**
 * The card's wire JSON, as Python's json.dumps(card, separators=(",", ":"),
 * sort_keys=True): sorted keys, no spaces, everything outside printable ASCII
 * escaped as \uXXXX (astral characters as surrogate pairs), numbers as
 * pyNumber describes.
 */
export declare function canonicalJson(card: unknown): string;
/**
 * `data:,<base64 JSON>`, or raw DEFLATE for large cards that need renderer 2+
 * (as the app's CardCodec). Validates first: the app decodes leniently, so a
 * typo sent here would arrive as a silent hole.
 */
export declare function cardUrl(card: unknown): string;
/** The id of the action a closed card shows as its answer. */
export declare const OUTCOME_ID = "clawcards-outcome";
/**
 * A card as it was sent, closed: the app draws an answered card with the
 * answer in place of its buttons, so this one is "answered" with a label of
 * ours ("Approved"). Its own actions stay, for the rows that name them, and the
 * one that was tapped carries the label, so the app still ticks its row. No
 * `exp`: a closed card doesn't expire. Returns the card and its URL.
 */
export declare function closedCard(sent: Card, label: string, bad: boolean, at: number, tapped?: string): {
    card: Card;
    url: string;
};
export declare const MAX_DECODE_URL: number;
export declare const MAX_DECODE_JSON: number;
/**
 * The card in a card URL, or null when it isn't one. Throws on a corrupt
 * payload, or one over MAX_DECODE_URL / MAX_DECODE_JSON.
 */
export declare function decodeCardUrl(url: string | null | undefined): Record<string, unknown> | null;
export {};
