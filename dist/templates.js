// Card templates: a card saved with {{slots}}, filled in at send time, so an
// agent doesn't redraw a shape it sends again and again (docs/plugin-plan.md,
// phase 4b). Filling is deliberately dumb: string slots, and one kind of
// repetition, on the parsed card. Whatever comes out is validated like any
// other card, so a template can't make a card a hand-written one couldn't.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import { CardError, cardErrors, cardUrl } from "./card.js";
export const TEMPLATES = { namespace: "templates", maxEntries: 200 };
export const MAX_TEMPLATE_BYTES = 32 * 1024;
const isObject = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VAR = /^[a-z][a-z0-9_]{0,39}$/i;
const SLOT = /\{\{\s*([^{}]*?)\s*\}\}/g;
const ITEM = "item.";
// Control and format characters, including invisible ones (zero-width space)
// and the line separators that render as breaks.
const UNSEEN = /[\p{Cc}\p{Cf}\u0085\u2028\u2029]/u;
const keys = (o) => Object.keys(o);
const chars = (s) => [...s].length;
/** A full-match test, compiled one way everywhere. */
function fullMatch(pattern) {
    return new RegExp(`^(?:${pattern})$`, "u");
}
const MAX_PATTERN = 300;
function fieldErrors(f, where, allowed, pinned) {
    if (!isObject(f))
        return [`${where} must be an object`];
    const errors = [];
    for (const k of keys(f))
        if (!allowed.has(k))
            errors.push(`${where} has unknown key "${k}"`);
    if (typeof f.name !== "string" || !VAR.test(f.name))
        errors.push(`${where}.name must be a name like "summary" (letters, digits, _)`);
    if (f.maxLength !== undefined && !(Number.isInteger(f.maxLength) && f.maxLength > 0))
        errors.push(`${where}.maxLength must be a positive whole number`);
    if (f.description !== undefined && typeof f.description !== "string")
        errors.push(`${where}.description must be a string`);
    if (f.pattern !== undefined) {
        // A pattern runs on the gateway's thread: only the operator's own, reviewed
        // templates may have one, so an agent can't save a regex that hangs it.
        if (!pinned)
            errors.push(`${where}.pattern is only for the owner's pinned templates; use maxLength`);
        else if (typeof f.pattern !== "string" || f.pattern.length > MAX_PATTERN)
            errors.push(`${where}.pattern must be a string of at most ${MAX_PATTERN} characters`);
        else {
            try {
                fullMatch(f.pattern);
            }
            catch (e) {
                errors.push(`${where}.pattern isn't a valid regular expression: ${e.message}`);
            }
        }
    }
    return errors;
}
const FIELD_KEYS = new Set(["name", "maxLength", "pattern", "description"]);
const VAR_KEYS = new Set([...FIELD_KEYS, "type", "required", "example", "max", "fields"]);
const TEMPLATE_KEYS = new Set(["name", "description", "vars", "ttlMinutes", "text", "card"]);
const TEXT_KEYS = new Set(["required", "includes"]);
const MAX_INCLUDES = 200;
/** Every {{slot}} in the template's own strings, with whether it's inside an $each. */
function slots(x, inEach, out, errors, path) {
    if (typeof x === "string") {
        for (const m of x.matchAll(SLOT))
            out.push({ slot: m[1], inEach });
        return;
    }
    if (Array.isArray(x)) {
        x.forEach((el, i) => {
            if (isObject(el) && "$each" in el) {
                if (inEach)
                    errors.push(`${path}[${i}]: an $each can't be inside another $each`);
                if (keys(el).sort().join() !== "$each,node" || typeof el.$each !== "string" || !isObject(el.node)) {
                    errors.push(`${path}[${i}]: an $each is exactly {"$each": "<list var>", "node": {…}}`);
                    return;
                }
                out.push({ slot: `$each:${el.$each}`, inEach: false });
                slots(el.node, true, out, errors, `${path}[${i}].node`);
            }
            else
                slots(el, inEach, out, errors, `${path}[${i}]`);
        });
        return;
    }
    if (isObject(x)) {
        for (const [k, v] of Object.entries(x)) {
            if (k === "$each")
                errors.push(`${path}: an $each belongs in a list of nodes`);
            slots(v, inEach, out, errors, `${path}.${k}`);
        }
    }
}
/** What's wrong with a template's own shape. Filling it is checked separately. */
export function templateErrors(t, { pinned = false } = {}) {
    if (!isObject(t))
        return ["the template must be an object"];
    const errors = [];
    for (const k of keys(t))
        if (!TEMPLATE_KEYS.has(k))
            errors.push(`unknown key "${k}"`);
    if (typeof t.name !== "string" || !NAME.test(t.name))
        errors.push(`name must be lowercase letters, digits and dashes, like "daily-status"`);
    if (typeof t.description !== "string" || !t.description.trim())
        errors.push("description must say what the template is for");
    if (t.ttlMinutes !== undefined && !(Number.isInteger(t.ttlMinutes) && t.ttlMinutes > 0 && t.ttlMinutes <= 60 * 24 * 30)) {
        errors.push("ttlMinutes must be a whole number of minutes, up to 30 days");
    }
    if (!isObject(t.card))
        errors.push("card must be the card JSON, with {{slots}}");
    if (!Array.isArray(t.vars))
        return [...errors, "vars must be a list"];
    const vars = new Map();
    t.vars.forEach((v, i) => {
        const where = `vars[${i}]`;
        errors.push(...fieldErrors(v, where, VAR_KEYS, pinned));
        if (!isObject(v))
            return;
        if (typeof v.name === "string") {
            if (vars.has(v.name))
                errors.push(`${where}: "${v.name}" is declared twice`);
            vars.set(v.name, v);
        }
        if (v.type !== "text" && v.type !== "list")
            errors.push(`${where}.type must be "text" or "list"`);
        if (v.required !== undefined && typeof v.required !== "boolean")
            errors.push(`${where}.required must be true or false`);
        if (!("example" in v))
            errors.push(`${where} needs an example, used to check the template`);
        if (v.type === "list") {
            if (v.maxLength !== undefined || v.pattern !== undefined)
                errors.push(`${where}: put maxLength and pattern on a list's fields`);
            if (v.max !== undefined && !(Number.isInteger(v.max) && v.max > 0))
                errors.push(`${where}.max must be a positive whole number`);
            if (!Array.isArray(v.fields) || !v.fields.length)
                errors.push(`${where}.fields must list each item's fields`);
            else {
                const seen = new Set();
                v.fields.forEach((f, j) => {
                    errors.push(...fieldErrors(f, `${where}.fields[${j}]`, FIELD_KEYS, pinned));
                    if (isObject(f) && typeof f.name === "string") {
                        if (seen.has(f.name))
                            errors.push(`${where}.fields[${j}]: "${f.name}" is declared twice`);
                        seen.add(f.name);
                    }
                });
            }
        }
        else if (v.max !== undefined || v.fields !== undefined)
            errors.push(`${where}: max and fields are for lists`);
    });
    if (!isObject(t.card))
        return errors;
    const found = [];
    slots(t.card, false, found, errors, "card");
    const eachVars = new Set();
    for (const { slot, inEach } of found) {
        if (slot.startsWith("$each:")) {
            const name = slot.slice(6);
            if (vars.get(name)?.type !== "list")
                errors.push(`$each "${name}" isn't a declared list var`);
            eachVars.add(name);
        }
        else if (slot.startsWith(ITEM)) {
            if (!inEach)
                errors.push(`{{${slot}}} is only meaningful inside an $each`);
        }
        else {
            const v = vars.get(slot);
            if (!v)
                errors.push(`{{${slot}}} isn't a declared var`);
            else if (v.type !== "text")
                errors.push(`{{${slot}}} is a list: use it with $each`);
        }
    }
    // An {{item.x}} must name a field of the list its $each walks.
    checkItemFields(t.card, vars, errors);
    errors.push(...textRuleErrors(t.text, vars));
    return errors;
}
function textRuleErrors(rule, vars) {
    if (rule === undefined)
        return [];
    if (!isObject(rule))
        return ["text must be an object: {required?, includes?}"];
    const errors = [];
    for (const k of keys(rule))
        if (!TEXT_KEYS.has(k))
            errors.push(`text has unknown key "${k}"`);
    if (!keys(rule).length)
        errors.push("text must set required, includes or both");
    if (rule.required !== undefined && typeof rule.required !== "boolean")
        errors.push("text.required must be true or false");
    if (rule.includes === undefined)
        return errors;
    if (typeof rule.includes !== "string" || !rule.includes.trim() || rule.includes.length > MAX_INCLUDES) {
        return [...errors, `text.includes must be text of at most ${MAX_INCLUDES} characters`];
    }
    if (UNSEEN.test(rule.includes))
        errors.push("text.includes has a line break, control or invisible character");
    // Its slots must always be filled, or it could come out empty and match anything.
    for (const m of rule.includes.matchAll(SLOT)) {
        const v = vars.get(m[1]);
        if (!v || v.type !== "text" || v.required !== true)
            errors.push(`text.includes: {{${m[1]}}} must be a required text var`);
    }
    return errors;
}
function checkItemFields(x, vars, errors, fields) {
    if (typeof x === "string") {
        if (!fields)
            return;
        for (const m of x.matchAll(SLOT)) {
            const s = m[1];
            if (s.startsWith(ITEM) && !fields.has(s.slice(ITEM.length)))
                errors.push(`{{${s}}} isn't a field of its list`);
        }
    }
    else if (Array.isArray(x)) {
        for (const el of x) {
            if (isObject(el) && typeof el.$each === "string" && isObject(el.node)) {
                const v = vars.get(el.$each);
                const names = new Set(Array.isArray(v?.fields) ? v.fields.filter(isObject).map((f) => String(f.name)) : []);
                checkItemFields(el.node, vars, errors, names);
            }
            else
                checkItemFields(el, vars, errors, fields);
        }
    }
    else if (isObject(x))
        for (const v of Object.values(x))
            checkItemFields(v, vars, errors, fields);
}
/** A var's text as it will be used, or why it can't be. */
function cleanText(raw, spec, where) {
    if (typeof raw !== "string")
        return { ok: false, error: `${where} must be text` };
    const text = raw.normalize("NFKC");
    if (UNSEEN.test(text))
        return { ok: false, error: `${where} has a line break, control or invisible character` };
    if (spec.maxLength !== undefined && chars(text) > spec.maxLength) {
        const hint = spec.description ? `. It's for: ${spec.description}` : "";
        return { ok: false, error: `${where} is ${chars(text)} characters; at most ${spec.maxLength}${hint}` };
    }
    if (spec.pattern !== undefined && !fullMatch(spec.pattern).test(text)) {
        return { ok: false, error: `${where} doesn't have the form this template needs` };
    }
    return { ok: true, text };
}
/**
 * Fill a template already passed by templateErrors. Each string of the
 * template has its slots replaced once, left to right; what's put in is
 * never looked at again, so a var holding "{{code}}" or "$each" is text.
 */
export function fillTemplate(t, given, nowSeconds) {
    if (given !== undefined && !isObject(given))
        return { ok: false, errors: ["vars must be an object of var names to values"] };
    const raw = (given ?? {});
    const errors = [];
    const declared = new Map(t.vars.map((v) => [v.name, v]));
    for (const k of keys(raw))
        if (!declared.has(k))
            errors.push(`"${k}" isn't one of this template's vars (${[...declared.keys()].join(", ")})`);
    const text = new Map();
    const lists = new Map();
    for (const v of t.vars) {
        const value = Object.hasOwn(raw, v.name) ? raw[v.name] : undefined;
        if (value === undefined) {
            if (v.required)
                errors.push(`"${v.name}" is required`);
            continue;
        }
        if (v.type === "text") {
            const c = cleanText(value, v, `"${v.name}"`);
            if (c.ok)
                text.set(v.name, c.text);
            else
                errors.push(c.error);
            continue;
        }
        if (!Array.isArray(value)) {
            errors.push(`"${v.name}" must be a list`);
            continue;
        }
        if (v.max !== undefined && value.length > v.max)
            errors.push(`"${v.name}" has ${value.length} items; at most ${v.max}`);
        // A required list with nothing in it would fill a card that shows none of it.
        if (v.required && value.length === 0)
            errors.push(`"${v.name}" is required: give at least one item`);
        const fields = v.fields ?? [];
        const names = fields.map((f) => f.name).sort().join();
        const items = [];
        value.forEach((item, i) => {
            const where = `"${v.name}"[${i}]`;
            if (!isObject(item) || keys(item).sort().join() !== names) {
                errors.push(`${where} must have exactly the fields ${fields.map((f) => f.name).join(", ")}`);
                return;
            }
            const out = {};
            for (const f of fields) {
                const c = cleanText(item[f.name], f, `${where}.${f.name}`);
                if (c.ok)
                    out[f.name] = c.text;
                else
                    errors.push(c.error);
            }
            items.push(out);
        });
        lists.set(v.name, items);
    }
    // A var the text rule needs can't be blank, or the rule would match any text.
    for (const m of t.text?.includes?.matchAll(SLOT) ?? []) {
        if (text.has(m[1]) && !text.get(m[1]).trim())
            errors.push(`"${m[1]}" can't be blank: the card's text must include it`);
    }
    if (errors.length)
        return { ok: false, errors };
    const fillString = (s, item) => s.replace(SLOT, (_m, slot) => (slot.startsWith(ITEM) ? item?.[slot.slice(ITEM.length)] : text.get(slot)) ?? "");
    const walk = (x, item) => {
        if (typeof x === "string")
            return fillString(x, item);
        if (Array.isArray(x)) {
            return x.flatMap((el) => isObject(el) && typeof el.$each === "string" && isObject(el.node)
                ? (lists.get(el.$each) ?? []).map((it) => walk(el.node, it))
                : [walk(el, item)]);
        }
        if (isObject(x))
            return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, walk(v, item)]));
        return x;
    };
    const card = walk(t.card);
    if (t.ttlMinutes !== undefined)
        card.exp = Math.floor(nowSeconds) + t.ttlMinutes * 60;
    if (!t.text)
        return { ok: true, card };
    const rule = { required: t.text.required === true };
    if (t.text.includes !== undefined)
        rule.includes = fillString(t.text.includes).normalize("NFKC");
    return { ok: true, card, text: rule };
}
/** Each var's example, as a fill would take it; only the required ones if asked. */
export const exampleVars = (t, requiredOnly = false) => Object.fromEntries(t.vars.filter((v) => !requiredOnly || v.required).map((v) => [v.name, v.example]));
/**
 * Why a template, valid in shape, can't be used: filled with every example,
 * and with only the required ones, it must make a card that can be sent.
 */
export function fillErrors(t, nowSeconds) {
    const errors = [];
    for (const [label, vars] of [["all its examples", exampleVars(t)], ["only its required vars", exampleVars(t, true)]]) {
        const filled = fillTemplate(t, vars, nowSeconds);
        if (!filled.ok) {
            errors.push(`filled with ${label}: ${filled.errors.join("; ")}`);
            continue;
        }
        const problems = cardErrors(filled.card);
        if (typeof filled.card.id === "string" && !/[^\s]/.test(filled.card.id))
            problems.push("the card's id comes out blank");
        if (!problems.length) {
            try {
                cardUrl(filled.card);
            }
            catch (e) {
                if (!(e instanceof CardError))
                    throw e;
                problems.push(e.message);
            }
        }
        if (problems.length)
            errors.push(`filled with ${label}, it doesn't make a valid card: ${problems.slice(0, 6).join("; ")}`);
    }
    return errors;
}
/** A pinned file is <name>.json, so its name is known, and reserved, even when the file can't be used. */
export const pinnedNames = (specs) => new Set(specs.map((s) => basename(s.path).replace(/\.json$/, "")));
/**
 * The operator's pinned templates, read from disk each time so an edited file
 * stops being offered at once. A file whose hash doesn't match, or that isn't
 * a valid template, isn't offered: the warning says why.
 */
export function loadPinned(specs, warn, read = readFileSync) {
    const out = new Map();
    for (const { path, sha256 } of specs) {
        const file = path.replace(/^~(?=\/)/, () => homedir());
        let bytes;
        try {
            bytes = read(file);
        }
        catch (e) {
            warn(`clawcards: pinned template ${path} can't be read: ${e.message}`);
            continue;
        }
        const got = createHash("sha256").update(bytes).digest("hex");
        if (got !== sha256.toLowerCase()) {
            warn(`clawcards: pinned template ${path} doesn't match its sha256, so it isn't offered`);
            continue;
        }
        let t;
        try {
            t = JSON.parse(bytes.toString("utf8"));
        }
        catch {
            warn(`clawcards: pinned template ${path} isn't JSON`);
            continue;
        }
        const errors = templateErrors(t, { pinned: true });
        if (!errors.length)
            errors.push(...fillErrors(t, Date.now() / 1000));
        if (errors.length) {
            warn(`clawcards: pinned template ${path} isn't a valid template: ${errors.slice(0, 3).join("; ")}`);
            continue;
        }
        const template = t;
        if (`${template.name}.json` !== basename(file)) {
            warn(`clawcards: pinned template ${path} must be named ${template.name}.json`);
            continue;
        }
        if (out.has(template.name)) {
            warn(`clawcards: two pinned templates are named "${template.name}"; neither is offered`);
            out.set(template.name, null);
            continue;
        }
        out.set(template.name, template);
    }
    for (const [name, t] of out)
        if (!t)
            out.delete(name);
    return out;
}
/**
 * Pinned first. A name the operator pinned is never served from the agent's
 * own templates, even while the pinned file can't be used.
 */
export async function findTemplate(name, pinned, saved, reserved) {
    const p = pinned.get(name);
    if (p)
        return { template: p, pinned: true };
    if (!NAME.test(name) || reserved.has(name))
        return undefined;
    const s = await saved.lookup(name);
    return s ? { template: s, pinned: false } : undefined;
}
