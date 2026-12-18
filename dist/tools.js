// The agent's tools: clawcards_validate, clawcards_send, clawcards_update and
// clawcards_template.
// Expected failures (a bad card, an unknown id, a chat that isn't allowed)
// come back as { ok: false } with a message saying what to fix, so the model
// can correct itself; only bugs throw.
import { cardVersion, fingerprint } from "./answers.js";
import { CardError, cardErrors, cardUrl, DEFLATE, MAX_URL } from "./card.js";
import { ImsgError } from "./imsg.js";
import { current, isStoreKey, keepVersions, storable } from "./store.js";
import { parseChatTarget } from "./targets.js";
import { fillErrors, fillTemplate, findTemplate, MAX_TEMPLATE_BYTES, templateErrors } from "./templates.js";
export const TOOL_NAMES = ["clawcards_validate", "clawcards_send", "clawcards_update", "clawcards_template"];
/** How long a send can take, with a margin. */
export const sendingMs = (config) => config.sendTimeoutMs + 120_000;
const result = (text, details) => ({
    content: [{ type: "text", text }],
    details,
});
const fail = (text, extra = {}) => result(text, { ok: false, error: text, ...extra });
const cardParam = {
    type: "object",
    description: "The card JSON (v2). See the clawcards skill for how to write one. Or give `template` and `vars` instead.",
};
const templateParam = { type: "string", description: "A saved template's name (clawcards_template list), instead of `card`." };
const varsParam = { type: "object", description: "The template's vars: each name to its text, or a list var to its items." };
const cardOrTemplate = { card: cardParam, template: templateParam, vars: varsParam };
function problemsText(errors) {
    const shown = errors.slice(0, 12).map((e) => `- ${e}`).join("\n");
    const more = errors.length > 12 ? `\n- …and ${errors.length - 12} more` : "";
    return `The card has ${errors.length} problem${errors.length === 1 ? "" : "s"}:\n${shown}${more}`;
}
/** Validate and pack, or a failure result to return as is. */
function pack(card) {
    const errors = cardErrors(card);
    if (errors.length)
        return fail(problemsText(errors), { errors });
    if (!isStoreKey(card.id)) {
        return fail("The card's `id` must not be blank, start or end with a space, or be over 512 bytes.");
    }
    try {
        return { url: cardUrl(card), card: card };
    }
    catch (e) {
        if (e instanceof CardError)
            return fail(`${e.message}. Move detail into "expanded", or shorten it.`);
        throw e;
    }
}
function idTaken(id, prior) {
    if (prior?.status === "sending")
        return `Card "${id}" is being sent right now; wait for that, or use a new id.`;
    if (prior?.status === "unknown") {
        return `A card with id "${id}" may already have arrived (its send didn't confirm). Use a new id for a new card.`;
    }
    return `A card with id "${id}" was already sent. To change it, call clawcards_update with that id; for a new card, use a new id.`;
}
const isFailure = (x) => typeof x === "object" && x !== null && "content" in x;
/** The iMessage conversation this tool call came from, if any. */
function currentChat(ctx) {
    const d = ctx.deliveryContext;
    if (d?.channel !== "imessage" || !d.to)
        return null;
    return parseChatTarget(d.to);
}
function replyRoute(ctx) {
    const { channel, to, accountId, threadId } = ctx.deliveryContext ?? {};
    return { channel, to, accountId, threadId };
}
/** Why a card's buttons would do nothing, if they would. */
function deadButtons(card, version, config, answers) {
    if (!version.offers.length)
        return null;
    if (!answers)
        return "This gateway is too old to tell an agent about answers (see its log), so these buttons would do nothing. Send the card without buttons.";
    if (!card.sessionKey)
        return "This isn't an agent conversation, so no one would be told about an answer and these buttons would do nothing. Send the card without buttons.";
    if (!card.chatKey.startsWith("group:") || config.owners.length)
        return null;
    return "In a group chat only the plugin's owners can answer a card, and none are set, so these buttons would do nothing. The owner can set plugins.entries.clawcards.config.owners, or send the card without buttons.";
}
/** Serialize work per card id, so two updates to one card can't interleave. */
function makeLocks() {
    const tails = new Map();
    return (key, work) => {
        const run = (tails.get(key) ?? Promise.resolve()).then(work, work);
        const tail = run.catch(() => { });
        tails.set(key, tail);
        void tail.then(() => tails.get(key) === tail && tails.delete(key));
        return run;
    };
}
export function createToolFactory(deps) {
    const now = deps.now ?? Date.now;
    const lock = makeLocks();
    const asOfNow = (card, config) => card && current(card, now(), sendingMs(config));
    const notConfigured = () => fail(`ClawCards isn't configured yet, so it can't send: ${deps.configProblems.join("; ")}. Then restart the gateway.`);
    /** The card these params give, filled from a template if they name one, and where it came from. */
    async function cardFrom(params) {
        const p = (params ?? {});
        if (p.template === undefined) {
            if (p.vars !== undefined)
                return fail("`vars` goes with `template`.");
            if (p.card === undefined)
                return fail("Give the `card`, or a `template` and its `vars`.");
            return { card: p.card, made: {} };
        }
        if (p.card !== undefined)
            return fail("Give either `card` or `template`, not both.");
        if (typeof p.template !== "string")
            return fail("`template` is a saved template's name.");
        const found = await findTemplate(p.template, deps.pinned(), deps.templates(), deps.reserved());
        if (!found)
            return fail(`No template is named "${p.template}". Use clawcards_template list to see them.`);
        const filled = fillTemplate(found.template, p.vars, now() / 1000);
        if (!filled.ok)
            return fail(`The vars don't fit template "${p.template}":\n${filled.errors.map((e) => `- ${e}`).join("\n")}`, { errors: filled.errors });
        return { card: filled.card, made: { template: found.template.name, ...(found.pinned ? { pinned: true } : {}) } };
    }
    return (ctx) => {
        const validate = {
            name: "clawcards_validate",
            label: "Check a ClawCards card",
            description: "Check a ClawCards card without sending it: every problem with its path, or the packed size. " +
                "clawcards_send runs the same check, so use this while drafting.",
            parameters: { type: "object", additionalProperties: false, properties: cardOrTemplate },
            async execute(_id, params) {
                const given = await cardFrom(params);
                if (isFailure(given))
                    return given;
                const packed = pack(given.card);
                if (isFailure(packed))
                    return packed;
                const compressed = packed.url.startsWith(DEFLATE);
                return result(`The card is valid: ${packed.url.length} of ${MAX_URL} bytes packed${compressed ? " (compressed)" : ""}.`, { ok: true, bytes: packed.url.length, limit: MAX_URL, compressed });
            },
        };
        const send = {
            name: "clawcards_send",
            label: "Send a ClawCards card",
            description: "Send a new ClawCards card into an iMessage chat, where the recipient's iPhone draws it with buttons. " +
                "Goes to the iMessage conversation you're in unless `chat` names another allowed chat. " +
                "Each card needs a new `id`; to change a sent card, use clawcards_update with the same id. " +
                "Don't also send a text: the card's summary is its text fallback. " +
                "Don't wait for the answer: a tap starts a new turn here with what they chose.",
            parameters: {
                type: "object",
                additionalProperties: false,
                properties: {
                    ...cardOrTemplate,
                    chat: {
                        type: "string",
                        description: "Chat to send to, if not the current iMessage conversation: a handle, chat_guid:…, chat_identifier:… or chat_id:…. Must be in the plugin's recipients.",
                    },
                },
            },
            async execute(_id, params, signal) {
                const p = params;
                if (!deps.config)
                    return notConfigured();
                const config = deps.config;
                const given = await cardFrom(params);
                if (isFailure(given))
                    return given;
                const packed = pack(given.card);
                if (isFailure(packed))
                    return packed;
                const card = packed.card;
                const here = currentChat(ctx);
                let target = here;
                if (p.chat !== undefined && (typeof p.chat !== "string" || !p.chat.trim())) {
                    return fail("`chat` must be a chat target string (a handle, chat_guid:…, chat_identifier:… or chat_id:…), or left out for the current conversation.");
                }
                if (typeof p.chat === "string") {
                    target = parseChatTarget(p.chat);
                    if (!target)
                        return fail(`"${p.chat}" isn't a chat target: use a handle, chat_guid:…, chat_identifier:… or chat_id:….`);
                    const allowed = config.recipients.map(parseChatTarget).some((r) => r?.key === target.key);
                    if (target.key !== here?.key && !allowed) {
                        return fail(`Cards can go to the current iMessage conversation or to the plugin's recipients; ${target.raw} is neither. The owner can add it to plugins.entries.clawcards.config.recipients.`);
                    }
                }
                if (!target) {
                    return fail("No chat to send to: this conversation isn't iMessage. Pass `chat` (one of the plugin's recipients).");
                }
                const first = { ...cardVersion(card, 0), ...given.made };
                const dead = deadButtons({ chatKey: target.key, sessionKey: ctx.sessionKey }, first, config, deps.answers);
                if (dead)
                    return fail(dead);
                return lock(card.id, async () => {
                    const store = deps.store();
                    const t = now();
                    const record = (status, guid = "", session = "") => storable({
                        cardId: card.id, status, chat: target.raw, chatKey: target.key, guid, session,
                        summary: card.summary, agentId: ctx.agentId, sessionKey: ctx.sessionKey,
                        ...(given.made.template ? { origin: given.made } : {}),
                        ...(target.key === here?.key ? { deliveryContext: replyRoute(ctx) } : {}),
                        versions: [first], nextVersion: 1, sentAt: t, updatedAt: t, updates: 0,
                    });
                    // If the gateway stops mid-send, this counts as "unknown" once a send
                    // would have ended: the card may have arrived, and can be answered.
                    const reserved = await store.registerIfAbsent(card.id, record("sending"));
                    if (!reserved)
                        return fail(idTaken(card.id, asOfNow(await store.lookup(card.id), config)));
                    let sent;
                    try {
                        sent = await deps.imsg().sendBalloon({ target, balloonId: config.balloonId, url: packed.url, summary: card.summary }, signal);
                    }
                    catch (e) {
                        if (!(e instanceof ImsgError)) {
                            await store.delete(card.id);
                            throw e;
                        }
                        if (!e.uncertain) {
                            await store.delete(card.id);
                            return fail(e.message);
                        }
                        // It may have arrived: keep the id so a retry can't send it twice.
                        await store.register(card.id, record("unknown"));
                        return fail(`${e.message}. Don't send it again with id "${card.id}": if it didn't arrive, send it as a new card with a new id.`, { maybeSent: true });
                    }
                    try {
                        await store.register(card.id, record("sent", sent.guid, sent.session));
                    }
                    catch (e) {
                        deps.logger.error(`clawcards: card ${card.id} was sent but couldn't be recorded: ${e.message}`);
                        return result(`Sent card "${card.id}", but it couldn't be recorded, so it can't be updated. Don't send it again: it can still be answered.`, { ok: true, cardId: card.id, guid: sent.guid, updatable: false });
                    }
                    deps.logger.info(`clawcards: sent card ${card.id}`);
                    const caveat = (sent.session ? "" : " imsg returned no session, so this card can't be updated in place.") +
                        // chat_id:N doesn't say whether it's a group.
                        (target.key.startsWith("rowid:") && first.offers.length && !config.owners.length
                            ? " If this is a group chat, no one's answer will count until the owner sets plugins.entries.clawcards.config.owners."
                            : "");
                    return result(`Sent card "${card.id}".${caveat}`, { ok: true, cardId: card.id, guid: sent.guid, updatable: Boolean(sent.session) });
                });
            },
        };
        const update = {
            name: "clawcards_update",
            label: "Update a ClawCards card",
            description: "Replace a card you sent, in place in the same bubble: live status (queued, 60%, done), or closing a card " +
                "after an answer (\"actions\": [] and a header badge with the outcome). Keep the same `id` and `summary`.",
            parameters: { type: "object", additionalProperties: false, properties: cardOrTemplate },
            async execute(_id, params, signal) {
                if (!deps.config)
                    return notConfigured();
                const config = deps.config;
                const given = await cardFrom(params);
                if (isFailure(given))
                    return given;
                const packed = pack(given.card);
                if (isFailure(packed))
                    return packed;
                let card = packed.card;
                let url = packed.url;
                return lock(card.id, async () => {
                    const store = deps.store();
                    const prior = asOfNow(await store.lookup(card.id), config);
                    if (!prior)
                        return fail(`No sent card has id "${card.id}"; send it with clawcards_send first.`);
                    if (prior.status === "sending")
                        return fail(`Card "${card.id}" is still being sent; try again in a moment.`);
                    if (prior.status === "unknown") {
                        return fail(`Card "${card.id}" can't be updated: its send didn't confirm, so there's nothing to replace. Send a new card with a new id.`);
                    }
                    // Fail closed: a missing agent id on either side matches only another missing one.
                    if ((prior.agentId ?? null) !== (ctx.agentId ?? null)) {
                        return fail(`Card "${card.id}" was sent by another agent; only it can update the card.`);
                    }
                    if (!prior.session || !prior.guid)
                        return fail(`Card "${card.id}" can't be updated in place: imsg didn't return its session.`);
                    const target = parseChatTarget(prior.chat);
                    if (!target)
                        return fail(`Card "${card.id}" has an unreadable chat on record.`);
                    // Recorded before sending: the new version can be tapped before
                    // imsg returns, and after an unconfirmed send it may still arrive.
                    // Identical content is the same version, so a retried update can't
                    // be answered twice. Numbers are never reused, even after a failed
                    // send: an answer may already have claimed one.
                    const versions = prior.versions ?? []; // absent in records from before answers were read
                    const number = prior.nextVersion ?? 1;
                    // A template with ttlMinutes gives each fill a new exp. A retry that
                    // differs from the last version only in exp is that version, so it
                    // can't be answered twice: keep the exp it had.
                    const last = versions.at(-1);
                    if (given.made.template && last?.exp !== undefined && typeof card.exp === "number" && card.exp !== last.exp) {
                        const same = { ...card, exp: last.exp };
                        if (fingerprint(same) === last.print) {
                            const repacked = pack(same);
                            if (isFailure(repacked))
                                return repacked;
                            card = repacked.card;
                            url = repacked.url;
                        }
                    }
                    // Pinned only when filled from the pinned template the card was first
                    // sent from: a pinned fill can't vouch for a card that began freehand
                    // (Messages keeps its first summary) or as another template. And only
                    // unchanged (a retry of the last, pinned, version): a re-fill that
                    // shows something new is a new card, not the one the owner pinned a
                    // meaning to, so it isn't pinned.
                    const keepsPin = given.made.pinned && prior.origin?.pinned && prior.origin.template === given.made.template
                        && last?.pinned === true && fingerprint(card) === last.print;
                    const made = given.made.template ? { template: given.made.template, ...(keepsPin ? { pinned: true } : {}) } : {};
                    // A version is trusted for what it was made from, not what came before:
                    // a hand-written update to a pinned template's card isn't pinned. (An
                    // update identical to the last version is that version, as it was.)
                    const version = { ...cardVersion(card, number), ...made };
                    const dead = deadButtons(prior, version, config, deps.answers);
                    if (dead)
                        return fail(dead);
                    const same = versions.at(-1)?.print === version.print;
                    const next = same
                        ? prior
                        : { ...prior, versions: keepVersions([...versions, version]), nextVersion: number + 1 };
                    await store.register(card.id, next);
                    try {
                        await deps.imsg().sendBalloon({ target, balloonId: config.balloonId, url, summary: card.summary, session: prior.session, replaceGuid: prior.guid }, signal);
                    }
                    catch (e) {
                        if (!(e instanceof ImsgError && e.uncertain))
                            await store.register(card.id, storable({ ...prior, nextVersion: next.nextVersion }));
                        if (e instanceof ImsgError)
                            return fail(e.message);
                        throw e;
                    }
                    await store.register(card.id, { ...next, updatedAt: now(), updates: prior.updates + 1 });
                    const unchanged = same && version.offers.length
                        ? " Its content is the same as before, so if it was already answered, another tap won't count; to ask again, change something in it."
                        : "";
                    const note = unchanged +
                        (card.summary === prior.summary
                            ? ""
                            : ` Note: Messages keeps the first summary ("${prior.summary}") as the label; put state in the card instead.`);
                    return result(`Updated card "${card.id}".${note}`, { ok: true, cardId: card.id, updates: prior.updates + 1 });
                });
            },
        };
        const template = {
            name: "clawcards_template",
            label: "ClawCards templates",
            description: "Card templates, so a shape you send again isn't drawn from scratch: `list` them before drawing a card, " +
                "`show` one, `save` a card you'll send again with {{slots}} (saving a name you saved replaces it), or `delete` one. " +
                "Then send with clawcards_send's `template` and `vars`. Pinned templates are the owner's and can't be changed.",
            parameters: {
                type: "object",
                additionalProperties: false,
                required: ["action"],
                properties: {
                    action: { type: "string", enum: ["list", "show", "save", "delete"] },
                    name: { type: "string", description: "For show and delete." },
                    template: {
                        type: "object",
                        description: "For save: {name, description, vars: [{name, type: \"text\"|\"list\", required?, description?, example, maxLength?, pattern?, max?, fields?}], ttlMinutes?, card}. " +
                            "Strings in card may hold {{var}}; a node list may hold {\"$each\": \"<list var>\", \"node\": {…{{item.<field>}}…}}.",
                    },
                },
            },
            async execute(_id, params) {
                const p = params;
                const saved = deps.templates();
                const pinned = deps.pinned();
                const reserved = deps.reserved();
                if (p.action === "list") {
                    const mine = (await saved.entries()).map((e) => e.value).filter((t) => !pinned.has(t.name) && !reserved.has(t.name));
                    const all = [...[...pinned.values()].map((t) => ({ t, pinned: true })), ...mine.map((t) => ({ t, pinned: false }))];
                    if (!all.length)
                        return result("No templates yet. Save one with action \"save\" when you'll send a card shape again.", { ok: true, templates: [] });
                    const templates = all.map(({ t, pinned }) => ({
                        name: t.name, description: t.description, pinned,
                        vars: t.vars.map((v) => ({ name: v.name, type: v.type, ...(v.required ? { required: true } : {}), ...(v.description ? { description: v.description } : {}) })),
                    }));
                    const lines = templates.map((t) => `- ${t.name}${t.pinned ? " (pinned)" : ""}: ${t.description} [${t.vars.map((v) => v.name).join(", ")}]`);
                    return result(`${templates.length} template${templates.length === 1 ? "" : "s"}:\n${lines.join("\n")}`, { ok: true, templates });
                }
                if (p.action === "show" || p.action === "delete") {
                    if (typeof p.name !== "string")
                        return fail("Give the template's `name`.");
                    const found = await findTemplate(p.name, pinned, saved, reserved);
                    if (!found)
                        return fail(`No template is named "${p.name}". Use action "list" to see them.`);
                    if (p.action === "show") {
                        return result(JSON.stringify(found.template, null, 1), { ok: true, pinned: found.pinned, template: found.template });
                    }
                    if (found.pinned)
                        return fail(`"${p.name}" is pinned by the owner and can't be deleted.`);
                    await saved.delete(p.name);
                    return result(`Deleted template "${p.name}".`, { ok: true });
                }
                if (p.action === "save") {
                    const t = p.template;
                    const errors = templateErrors(t);
                    if (errors.length)
                        return fail(problemsText(errors).replace("The card has", "The template has"), { errors });
                    const tpl = t;
                    if (pinned.has(tpl.name) || reserved.has(tpl.name))
                        return fail(`"${tpl.name}" is a pinned template; save yours under another name.`);
                    if (Buffer.byteLength(JSON.stringify(tpl)) > MAX_TEMPLATE_BYTES)
                        return fail(`The template is over ${MAX_TEMPLATE_BYTES / 1024} KiB.`);
                    const unusable = fillErrors(tpl, now() / 1000);
                    if (unusable.length)
                        return fail(`The template can't be used as it is:\n${unusable.map((e) => `- ${e}`).join("\n")}`, { errors: unusable });
                    await saved.register(tpl.name, storable(tpl));
                    return result(`Saved template "${tpl.name}". Send it with clawcards_send {"template": "${tpl.name}", "vars": {…}}.`, { ok: true });
                }
                return fail('`action` must be "list", "show", "save" or "delete".');
            },
        };
        return [validate, send, update, template];
    };
}
