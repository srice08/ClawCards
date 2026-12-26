// The subset of JSON Schema the card schemas use, ported from
// examples/cardlib.py (schema_errors). Messages match the Python ones so an
// agent sees the same text whichever side checked its card. Any keyword
// outside the subset is a schema bug and throws, so a schema can't lean on a
// check this validator would silently skip.
const KEYWORDS = new Set([
    "$schema", "$id", "$defs", "$ref", "title", "description", "type", "const", "enum",
    "required", "properties", "additionalProperties", "items", "minItems", "minLength",
    "minimum", "maximum", "pattern", "allOf", "if", "then",
]);
const isObject = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const isNumber = (x) => typeof x === "number";
const TYPES = {
    object: isObject,
    array: Array.isArray,
    string: (x) => typeof x === "string",
    boolean: (x) => typeof x === "boolean",
    integer: (x) => Number.isInteger(x),
    number: isNumber,
};
/** Python's json.dumps(x, ensure_ascii=False) layout: ", " and ": " separators. */
export function pyShow(x) {
    if (Array.isArray(x))
        return `[${x.map(pyShow).join(", ")}]`;
    if (isObject(x)) {
        return `{${Object.entries(x).map(([k, v]) => `${JSON.stringify(k)}: ${pyShow(v)}`).join(", ")}}`;
    }
    if (x === null || x === undefined)
        return "null";
    return JSON.stringify(x);
}
/** Python's == on JSON values: structural, key order ignored. */
function deepEqual(a, b) {
    if (Array.isArray(a) || Array.isArray(b)) {
        return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
    }
    if (isObject(a) || isObject(b)) {
        if (!isObject(a) || !isObject(b))
            return false;
        const keys = Object.keys(a);
        return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
    }
    return a === b;
}
/** First `n` code points, as Python slices strings. */
const head = (s, n) => Array.from(s).slice(0, n).join("");
function resolveRef(root, ref) {
    let target = root;
    for (const part of ref.replace(/^#\//, "").split("/")) {
        if (!isObject(target) || !(part in target))
            throw new Error(`schema $ref ${ref} does not resolve`);
        target = target[part];
    }
    return target;
}
/** Errors for `value` against `schema`, each as "<path>: <problem>". */
export function schemaErrors(value, schema, root = schema, path = "card") {
    const unknown = Object.keys(schema).filter((k) => !KEYWORDS.has(k));
    if (unknown.length)
        throw new Error(`schema uses unsupported keywords ${pyShow(unknown.sort())}`);
    if (typeof schema.$ref === "string")
        return schemaErrors(value, resolveRef(root, schema.$ref), root, path);
    const type = schema.type;
    if (type !== undefined) {
        const check = TYPES[type];
        if (!check)
            throw new Error(`schema uses unsupported type ${type}`);
        if (!check(value))
            return [`${path}: expected ${type}, got ${head(pyShow(value), 40)}`];
    }
    if ("const" in schema && !deepEqual(value, schema.const)) {
        return [`${path}: must be ${pyShow(schema.const)}, got ${pyShow(value)}`];
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
        return [`${path}: ${pyShow(value)} is not one of ${schema.enum.join(", ")}`];
    }
    const errors = [];
    if (isObject(value)) {
        const props = (schema.properties ?? {});
        for (const k of (schema.required ?? [])) {
            if (!(k in value))
                errors.push(`${path}: missing required field '${k}'`);
        }
        const extra = schema.additionalProperties ?? true;
        for (const [k, item] of Object.entries(value)) {
            if (Object.hasOwn(props, k))
                errors.push(...schemaErrors(item, props[k], root, `${path}.${k}`));
            else if (extra === false)
                errors.push(`${path}: unknown field '${k}'`);
            else if (isObject(extra))
                errors.push(...schemaErrors(item, extra, root, `${path}.${k}`));
        }
    }
    if (Array.isArray(value)) {
        const minItems = schema.minItems ?? 0;
        if (value.length < minItems)
            errors.push(`${path}: needs at least ${minItems} item(s)`);
        if (isObject(schema.items)) {
            value.forEach((item, i) => {
                // Name the node type in the path: body[2](row).title
                const kind = isObject(item) && typeof item.type === "string" ? `(${item.type})` : "";
                errors.push(...schemaErrors(item, schema.items, root, `${path}[${i}]${kind}`));
            });
        }
    }
    if (typeof value === "string") {
        if (Array.from(value).length < (schema.minLength ?? 0)) {
            errors.push(`${path}: must not be empty`);
        }
        if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) {
            errors.push(`${path}: ${pyShow(value)} does not match ${schema.pattern}`);
        }
    }
    if (isNumber(value)) {
        if (isNumber(schema.minimum) && value < schema.minimum) {
            errors.push(`${path}: ${value} is below the minimum ${schema.minimum}`);
        }
        if (isNumber(schema.maximum) && value > schema.maximum) {
            errors.push(`${path}: ${value} is above the maximum ${schema.maximum}`);
        }
    }
    for (const sub of (schema.allOf ?? []))
        errors.push(...schemaErrors(value, sub, root, path));
    if (isObject(schema.if) && schemaErrors(value, schema.if, root, path).length === 0) {
        errors.push(...schemaErrors(value, (schema.then ?? {}), root, path));
    }
    return errors;
}
