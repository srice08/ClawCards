// What a card says where the app can't draw it: Messages on a Mac, and a phone
// without the app. There the bubble is only a bold line, the card's summary,
// and one smaller line under it. This writes that second line from the card
// itself, so it always says what the card says: how it stands, its first
// facts, then how to answer.
//
// Unlike the summary, whose first wording Messages keeps as the label, this
// line is replaced with each update, so it's where a Mac sees "✓ Approved".
const isObject = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const list = (x) => (Array.isArray(x) ? x.filter(isObject) : []);
const text = (x) => (typeof x === "string" ? x.replace(/\s+/g, " ").trim() : "");
/** The parts that say something, joined. */
const join = (parts, by) => parts.map(text).filter(Boolean).join(by);
/**
 * Characters for the whole line, "…" aside. A Mac's bubble was seen to show two
 * lines of 41 to 48 (2026-12-26); a third wasn't seen, so nothing counts on one.
 */
const MAX_LINE = 82;
/** Characters for the facts, when how to answer leaves that much. */
const MAX_FACTS = 60;
/** Characters for the buttons' names, before "Answer" stands in for them. */
const MAX_LABELS = 24;
const ANSWERS = new Set(["confirm", "choice", "submit"]);
/** What one node says, as short facts. Charts, tables and tabs say nothing in a line. */
function factsOf(node) {
    const items = list(node.items);
    switch (node.type) {
        case "header": return [text(node.subtitle)]; // the title is what the summary says
        case "text":
        case "callout": return [text(node.text)];
        case "badge": return [text(node.label)];
        case "kv": return [join([node.key, node.value], ": ")];
        case "row": return [join([node.title, node.trailing], " ")];
        case "stats": return items.map((i) => join([i.value, i.label], " "));
        case "timeline": {
            const current = items.find((i) => i.state === "current");
            return current ? [join([current.title, current.subtitle], ", ")] : items.map((i) => join([i.time, i.title], " "));
        }
        case "ring": return [join([node.label, node.sublabel], ", ")];
        case "progress": return [text(node.label) || `${Math.round(Number(node.value) * 100)}%`];
        case "swatches":
        case "checklist": return items.map((i) => text(i.label));
        case "chips":
        case "choice": return [join([node.label, join(Array.isArray(node.options) ? node.options : [], ", ")], ": ")];
        default: return list(node.children).flatMap(factsOf); // section and the stacks
    }
}
/** How the card stands: the outcome it was closed with, or the badge on its header. */
function stateOf(card) {
    const body = list(card.body);
    if (isObject(card.result)) {
        const id = card.result.actionId;
        const outcome = list(card.actions).find((a) => a.id === id);
        if (!outcome)
            return "";
        // Drawn red, "Deleted" may be just what they asked for: only its words say it.
        return outcome.destructive === true ? text(outcome.label) : `✓ ${text(outcome.label)}`;
    }
    const badge = body.find((n) => n.type === "header")?.badge;
    return isObject(badge) ? text(badge.label) : "";
}
/** How to answer from here, or where the rest of the card is. */
function howTo(card) {
    if (isObject(card.result))
        return "";
    const actions = list(card.actions).filter((a) => ANSWERS.has(String(a.kind)));
    if (!actions.length)
        return list(card.expanded).length ? "More on iPhone" : "";
    // Rows to pick from are among the facts already. Naming only the other
    // buttons would read as if they were all there is to answer.
    const rows = new Set(list(card.body).filter((n) => n.type === "row").map((n) => n.action));
    const labels = actions.some((a) => rows.has(a.id)) ? [] : actions.map((a) => text(a.label));
    const named = labels.length > 2 ? `${labels.slice(0, -1).join(", ")} or ${labels.at(-1)}` : labels.join(" or ");
    const what = !labels.length ? "Pick" : named.length > MAX_LABELS ? "Answer" : named;
    return `${what} on iPhone, or reply here`;
}
/** Whether `whole` says `part`, as whole words: "London" doesn't say "On", nor "15 days" "5 days". */
function within(whole, part) {
    const literal = part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, "iu").test(whole);
}
/** The line under the summary, for a Mac. "" when the card has nothing to add to its summary. */
export function macLine(card) {
    const summary = text(card.summary);
    const facts = [];
    for (const fact of [stateOf(card), ...list(card.body).flatMap(factsOf)]) {
        if (!fact || within(summary, fact) || facts.some((f) => within(f, fact)))
            continue;
        // "In transit, Portland" says what "In transit" did: it takes its place.
        const shorter = facts.findIndex((f) => within(fact, f));
        if (shorter >= 0)
            facts[shorter] = fact;
        else
            facts.push(fact);
    }
    // Whole facts only, in order. "…" where some are left out, so a line never
    // passes for all of a card that says more.
    const shown = [];
    const how = howTo(card);
    const most = Math.min(MAX_FACTS, how ? MAX_LINE - how.length - 3 : MAX_LINE);
    let room = most;
    for (const fact of facts) {
        const length = [...fact].length;
        if (length > room) {
            const cut = shown.length ? "" : [...fact].slice(0, most - 1).join("").replace(/\s+\S*$/, "");
            shown.push(`${cut}…`);
            break;
        }
        shown.push(fact);
        room -= length + 3;
    }
    return [...shown, how].filter(Boolean).join(" · ");
}
