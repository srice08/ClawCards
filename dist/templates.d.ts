import { readFileSync } from "node:fs";
import type { KeyedStore } from "./host.ts";
export type FieldSpec = {
    name: string;
    maxLength?: number;
    pattern?: string;
    /** What belongs here: shown with the template, and in the error when the text is too long. */
    description?: string;
};
export type VarSpec = FieldSpec & {
    type: "text" | "list";
    required?: boolean;
    /** A text var's example is a string; a list's, an array of items. */
    example: unknown;
    /** list only: the most items. */
    max?: number;
    /** list only: each item's fields. */
    fields?: FieldSpec[];
};
export type Template = {
    name: string;
    description: string;
    vars: VarSpec[];
    /** The filled card's `exp` is this many minutes after it's filled. */
    ttlMinutes?: number;
    /** What the message sent just before the card must be: there at all, and holding this (with slots). */
    text?: TextRule;
    card: Record<string, unknown>;
};
export type TextRule = {
    required?: boolean;
    includes?: string;
};
/** A template as offered, and where it came from. */
export type Offered = {
    template: Template;
    pinned: boolean;
};
export declare const TEMPLATES: {
    namespace: string;
    maxEntries: number;
};
export declare const MAX_TEMPLATE_BYTES: number;
type Json = Record<string, unknown>;
/** What's wrong with a template's own shape. Filling it is checked separately. */
export declare function templateErrors(t: unknown, { pinned }?: {
    pinned?: boolean | undefined;
}): string[];
/** The text rule as filled: `includes` with its slots replaced. */
export type FilledTextRule = {
    required: boolean;
    includes?: string;
};
export type Filled = {
    ok: true;
    card: Record<string, unknown>;
    text?: FilledTextRule;
} | {
    ok: false;
    errors: string[];
};
/**
 * Fill a template already passed by templateErrors. Each string of the
 * template has its slots replaced once, left to right; what's put in is
 * never looked at again, so a var holding "{{code}}" or "$each" is text.
 */
export declare function fillTemplate(t: Template, given: unknown, nowSeconds: number): Filled;
/** Each var's example, as a fill would take it; only the required ones if asked. */
export declare const exampleVars: (t: Template, requiredOnly?: boolean) => Json;
/**
 * Why a template, valid in shape, can't be used: filled with every example,
 * and with only the required ones, it must make a card that can be sent.
 */
export declare function fillErrors(t: Template, nowSeconds: number): string[];
export type PinnedSpec = {
    path: string;
    sha256: string;
};
/** A pinned file is <name>.json, so its name is known, and reserved, even when the file can't be used. */
export declare const pinnedNames: (specs: PinnedSpec[]) => Set<string>;
/**
 * The operator's pinned templates, read from disk each time so an edited file
 * stops being offered at once. A file whose hash doesn't match, or that isn't
 * a valid template, isn't offered: the warning says why.
 */
export declare function loadPinned(specs: PinnedSpec[], warn: (msg: string) => void, read?: typeof readFileSync): Map<string, Template>;
/**
 * Pinned first. A name the operator pinned is never served from the agent's
 * own templates, even while the pinned file can't be used.
 */
export declare function findTemplate(name: string, pinned: Map<string, Template>, saved: KeyedStore<Template>, reserved: Set<string>): Promise<Offered | undefined>;
export {};
