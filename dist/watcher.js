// Watches chat.db for answers and starts the agent's turn for each one.
//
// Nothing is lost or counted twice across restarts: an accepted answer is
// claimed and stored with its event text first, then delivered, then marked.
// The read position only moves past rows that are settled.
import { answerFacts, answerText, judge, REMINDER_NOTE, REPEAT_NOTE, untouched } from "./answers.js";
import { withCardLock } from "./locks.js";
import { current, isStoreKey, storable } from "./store.js";
/** How long a row may wait for its other half; longer while its card is being sent. */
export const HOLD_MS = 60_000;
const BATCH = 200;
/** About a day. A refusal starts no turn, so trying again can't repeat anything. */
const MAX_ATTEMPTS = 300;
/** A turn that failed, or left the card as it was, is tried once more; it may already have acted. */
const MAX_TURNS = 2;
/** Long enough for a short model outage to pass. */
const TURN_RETRY_MS = 5 * 60_000;
/**
 * A cancelled turn is a person's Stop, or the gateway going down. It stays
 * open this long: if the gateway is gone by then, its next start tells the
 * agent.
 */
const CANCEL_GRACE_MS = 30_000;
const MAX_BACKOFF_MS = 5 * 60_000;
/**
 * The ids of cards sent straight from a Mac to test a phone (phone-test/).
 * Someone is tapping through them on purpose, and no agent is waiting.
 */
const TEST_CARD = /^phonetest-[0-9a-f]{6}-\d+$/;
/**
 * Stores what `tell` will say, for the watcher running now or the next to
 * start. Null when there's no agent to tell; `fresh` is false if it's stored already.
 */
export async function storeNotice(deliveries, id, notice) {
    const { text, sessionKey, deliveryContext } = notice;
    const agentId = notice.agentId ?? agentOf(sessionKey);
    if (!agentId)
        return null;
    const delivery = storable({ status: "pending", attempts: 0, turns: 0, text, agentId, sessionKey, deliveryContext });
    return { delivery, fresh: await deliveries.registerIfAbsent(id, delivery) };
}
const agentOf = (sessionKey) => sessionKey?.match(/^agent:([^:]+):/)?.[1];
/** What a delivery tells the agent about, for the log. */
const about = (d) => (d.tapGuid === undefined ? "a card that didn't go" : "an answer");
const message = (e) => (e instanceof Error ? e.message : String(e));
export function createWatcher(deps) {
    const now = deps.now ?? Date.now;
    const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => void setTimeout(resolve, ms).unref()));
    const { logger } = deps;
    const inFlight = deps.inFlight ?? new Map();
    let source;
    let rowid;
    /** The newest message when last noted: the position follows it later. */
    let mark;
    let timer;
    let running;
    let stopped = false;
    let loaded = false;
    let lastError = "";
    /** Errors from chat.db itself, which have their own advice. */
    class ChatDbError extends Error {
    }
    const chatDb = async (work) => {
        try {
            return await work();
        }
        catch (e) {
            throw new ChatDbError(message(e));
        }
    };
    // Rows past the read position: when a waiting one was first seen, and which
    // are already settled (they're read again until the waiting one is done).
    const heldSince = new Map();
    const settled = new Set();
    const keyOf = (row) => `${row.rowid}/${row.chatRowid}`;
    const pending = new Map();
    /** Answers left open by an earlier run. Once per start: after that, `pending` is the truth. */
    async function load() {
        // Another watcher in this process may still be delivering some (the
        // service was restarted). Take those over only if that fails. Noted
        // before reading the store, so one finishing meanwhile isn't repeated.
        const elsewhere = [...inFlight];
        /** Queue a stored answer again, unless its turns are used up. */
        const reopen = async (claim, delivery) => {
            if (delivery?.status !== "pending" && delivery?.status !== "accepted")
                return;
            if (delivery.turns >= MAX_TURNS) {
                logger.error(`clawcards: gave up telling the agent about ${about(delivery)}: none of the ${delivery.turns} turns for it finished`);
                await deps.deliveries.register(claim, { ...delivery, status: "failed" });
                return;
            }
            pending.set(claim, { claim, delivery, repeat: delivery.turns > 0 || delivery.tried === true, dueAt: delivery.dueAt ?? 0, busy: false });
        };
        for (const { key, value } of await deps.deliveries.entries()) {
            if (!elsewhere.some(([claim]) => claim === key))
                await reopen(key, value);
        }
        for (const [claim, other] of elsewhere) {
            void other.done
                .then(async () => reopen(claim, await deps.deliveries.lookup(claim)))
                .catch((e) => logger.error(`clawcards: couldn't check on a delivery: ${message(e)}`));
        }
    }
    async function begin() {
        if (source)
            return source;
        const opened = await chatDb(deps.open);
        try {
            const latest = await chatDb(() => opened.latest());
            const saved = (await deps.position.lookup("chat.db"))?.rowid;
            // A saved position past the end means chat.db was replaced.
            // With none, start before the oldest card on record: its answer may
            // have come before chat.db could be read.
            const oldest = saved === undefined
                ? (await deps.cards.entries()).reduce((t, { value }) => Math.min(t, value.sentAt), Infinity)
                : Infinity;
            rowid = saved !== undefined ? Math.min(saved, latest)
                : oldest === Infinity ? latest
                    : await chatDb(() => opened.startFor(oldest / 1000 - 60));
            mark = undefined;
            if (saved !== rowid)
                await deps.position.register("chat.db", { rowid });
        }
        catch (e) {
            opened.close();
            throw e;
        }
        source = opened;
        return opened;
    }
    /** Judge one row. False while it has to wait. */
    async function settle(row) {
        if (row.self)
            return true; // a card the Mac sent: nothing to judge or say
        const cardId = typeof row.card?.id === "string" ? row.card.id : "";
        // The id only finds our record; judge() ties the row to it by guid and chat.
        const stored = isStoreKey(cardId) ? await deps.cards.lookup(cardId) : undefined;
        const record = stored && current(stored, now(), deps.sendingMs);
        // What the sender wrote can't be allowed to stop the watcher: content
        // that breaks judging is settled here. Storage errors still propagate,
        // and the row is tried again.
        let verdict;
        let text = "";
        try {
            verdict = judge(row, record, deps.owners);
            if (verdict.kind === "accept")
                text = answerText(record, verdict.answer, row.sentAt);
        }
        catch {
            verdict = { kind: "ignore", reason: "unreadable content" };
        }
        if (verdict.kind === "hold") {
            const key = keyOf(row);
            const since = heldSince.get(key) ?? now();
            heldSince.set(key, since);
            if (now() - since < (record?.status === "sending" ? deps.sendingMs : HOLD_MS))
                return false;
            heldSince.delete(key);
        }
        if (verdict.kind === "skip")
            return true;
        if (verdict.kind !== "accept") {
            logger.info(`clawcards: ignored an answer (row ${row.rowid}): ${verdict.reason}`);
            return true;
        }
        const { answer } = verdict;
        const sessionKey = record.sessionKey;
        const agentId = record.agentId ?? agentOf(sessionKey);
        if (!sessionKey || !agentId) {
            logger.error(`clawcards: card ${record.cardId} was answered, but it was sent outside an agent session, so no one can be told`);
            return true;
        }
        const delivery = {
            tapGuid: row.guid, answered: { cardId: record.cardId, chatKey: record.chatKey }, facts: storable(answerFacts(answer)), status: "pending", attempts: 0, turns: 0,
            text, agentId, sessionKey,
            ...(record.deliveryContext ? { deliveryContext: record.deliveryContext } : {}),
            // Told to check with them first, the agent may rightly leave the card as it is.
            ...(record.session && !answer.uncertain && (!answer.superseded || answer.voided || answer.expired)
                ? { watch: { cardId: record.cardId, updates: record.updates, nextVersion: record.nextVersion ?? 1, ...(record.voided ? { voided: true } : {}) } }
                : {}),
        };
        // A row can be read again after a restart, when the card's versions have
        // changed: it keeps the claim it first counted for.
        if (!isStoreKey(row.guid))
            return true;
        // Too late, and someone answered in time: that's settled already.
        if (answer.expired && (await deps.deliveries.lookup(answer.expired.onTime))) {
            logger.info(`clawcards: ignored an answer (row ${row.rowid}): it came after card ${record.cardId} expired, and it was already answered`);
            return true;
        }
        const counted = await deps.taps.lookup(row.guid);
        if (!counted)
            await deps.taps.register(row.guid, { claim: answer.claim });
        const claim = counted?.claim ?? answer.claim;
        if (await deps.deliveries.registerIfAbsent(claim, delivery)) {
            logger.info(`clawcards: card ${record.cardId} was answered${answer.expired ? " after it expired" : ""} (row ${row.rowid})`);
            pending.set(claim, { claim, delivery, repeat: false, dueAt: 0, busy: false });
            // Not awaited: a slow update to the card mustn't hold up reading taps.
            if (!answer.uncertain && !answer.expired)
                void remember(record.cardId, { n: answer.version, actionId: answer.action.id });
        }
        else if ((await deps.deliveries.lookup(claim))?.tapGuid !== row.guid) {
            logger.info(`clawcards: ignored an answer (row ${row.rowid}): card ${record.cardId} was already answered`);
        }
        return true;
    }
    /** So a card closed later can still show which row was tapped. Not worth failing an answer over. */
    async function remember(cardId, answered) {
        try {
            await withCardLock(cardId, async () => {
                const card = await deps.cards.lookup(cardId);
                if (card)
                    await deps.cards.register(cardId, storable({ ...card, answered }));
            });
        }
        catch (e) {
            logger.warn(`clawcards: couldn't note the answer on card ${cardId}: ${message(e)}`);
        }
    }
    async function read() {
        // Doesn't need chat.db, so it doesn't wait for it.
        if (!loaded)
            await load();
        loaded = true;
        const db = await begin();
        const latest = await chatDb(() => db.latest());
        let firstWaiting = Infinity;
        // Page by page to the end, past rows that have to wait.
        for (let from = rowid;;) {
            const rows = await chatDb(() => db.after(from, BATCH));
            for (const row of rows) {
                const key = keyOf(row);
                if (!settled.has(key)) {
                    if (await settle(row))
                        settled.add(key);
                    else
                        firstWaiting = Math.min(firstWaiting, row.rowid);
                }
            }
            if (stopped)
                return; // not everything was seen, so the position stays
            if (rows.length < BATCH)
                break;
            // From the last message again: it may be in more chats than fit here.
            const last = rows.at(-1).rowid;
            from = last - 1 > from ? last - 1 : last;
        }
        // The position only moves to where the newest message was a minute ago: a
        // tap's row may be filled in after later ones. It follows ordinary
        // messages too, so a pass never scans more than about two minutes' worth.
        let next = rowid;
        if (!mark || now() - mark.at >= HOLD_MS) {
            if (mark)
                next = Math.max(next, Math.min(mark.rowid, firstWaiting - 1));
            mark = { rowid: latest, at: now() };
        }
        if (next !== rowid) {
            await deps.position.register("chat.db", { rowid: next });
            rowid = next;
            const passed = (key) => Number(key.split("/")[0]) <= next;
            for (const key of heldSince.keys())
                if (passed(key))
                    heldSince.delete(key);
            for (const key of settled)
                if (passed(key))
                    settled.delete(key);
        }
    }
    /** Whether an answer's card is as it was at the tap. False when that can't be told: a needless reminder is worse than none. */
    async function leftOpen({ watch }) {
        if (!watch)
            return false;
        try {
            return untouched(await deps.cards.lookup(watch.cardId), watch);
        }
        catch (e) {
            logger.warn(`clawcards: couldn't check on answered card ${watch.cardId}: ${message(e)}`);
            return false;
        }
    }
    /**
     * Deliver one answer and follow it to the end of its turn. It runs on if
     * the service is restarted meanwhile (see inFlight).
     */
    async function deliver(p) {
        p.busy = true;
        const what = about(p.delivery);
        const save = async (change) => {
            p.delivery = { ...p.delivery, ...change };
            await deps.deliveries.register(p.claim, p.delivery);
        };
        /** For what must be recorded but must not change what happens next. */
        const record = async (change, tries) => {
            for (let i = 1;; i++) {
                try {
                    return await save(change);
                }
                catch (e) {
                    logger.warn(`clawcards: couldn't record ${what} as ${change.status}: ${message(e)}`);
                    if (i >= tries)
                        return;
                    await sleep(5000);
                }
            }
        };
        const { text, agentId, sessionKey, deliveryContext } = p.delivery;
        let error;
        let refused = true;
        try {
            // First, so that whatever stops us from here on leaves a trace.
            await save({ tried: true });
            const receipt = deps.events.enqueueSessionEvent(p.repeat ? `${text}\n${p.delivery.reminder ? REMINDER_NOTE : REPEAT_NOTE}` : text, {
                agentId, sessionKey, createIfMissing: true, ...(deliveryContext ? { deliveryContext } : {}),
            });
            receipt.settled.catch(() => { }); // awaited below, if it's accepted
            const accepted = await receipt.accepted;
            if (accepted.ok) {
                // The gateway's queue is in memory, so it isn't done until the turn
                // ends. The person can't tap again: if the turn fails (the model was
                // down, say), tell the agent once more.
                p.repeat = true;
                refused = false;
                await record({ status: "accepted", turns: p.delivery.turns + 1 }, 2);
                const status = await receipt.settled.then((o) => o.status, () => "failed");
                if (status !== "failed") {
                    if (status === "cancelled")
                        await sleep(CANCEL_GRACE_MS);
                    if (status === "unknown" && (await leftOpen(p.delivery))) {
                        const card = `card ${p.delivery.watch.cardId}`;
                        if (p.delivery.turns < MAX_TURNS) {
                            logger.warn(`clawcards: nothing has happened to ${card} since it was answered, so that turn may have failed: reminding the agent`);
                            p.dueAt = now();
                            await record({ status: "pending", reminder: true, dueAt: p.dueAt }, 2);
                            p.busy = false;
                            return;
                        }
                        logger.warn(`clawcards: ${card} is still as it was when it was answered, after telling the agent ${p.delivery.turns} times`);
                    }
                    await record({ status: "delivered" }, 12);
                    pending.delete(p.claim);
                    return;
                }
                error = "the agent's turn failed";
            }
            else {
                error = accepted.error;
            }
        }
        catch (e) {
            error = message(e);
        }
        const attempts = p.delivery.attempts + (refused ? 1 : 0);
        p.dueAt = now() + (refused ? Math.min(5000 * 2 ** Math.min(attempts - 1, 10), MAX_BACKOFF_MS) : TURN_RETRY_MS);
        const giveUp = attempts >= MAX_ATTEMPTS || p.delivery.turns >= MAX_TURNS;
        const tries = `${attempts} refused, ${p.delivery.turns} turns`;
        if (giveUp) {
            logger.error(`clawcards: gave up telling the agent about ${what} (${tries}): ${error}`);
        }
        else if (attempts <= 5 || attempts % 12 === 0) {
            logger.warn(`clawcards: couldn't tell the agent about ${what} (${tries}), trying again: ${error}`);
        }
        await record({ attempts, dueAt: p.dueAt, ...(refused ? { tried: p.repeat } : {}), status: giveUp ? "failed" : "pending" }, 2);
        if (giveUp)
            pending.delete(p.claim);
        p.busy = false;
    }
    /** One pass: read new rows, then start every delivery that's due. */
    async function tick() {
        try {
            await read();
            lastError = "";
        }
        catch (e) {
            source?.close();
            source = undefined;
            // Once per distinct problem, not every poll.
            if (message(e) !== lastError) {
                lastError = message(e);
                logger.error(e instanceof ChatDbError
                    ? `clawcards: can't read answers from chat.db: ${lastError}. The gateway must run on the Mac that has Messages, with Full Disk Access (or set chatDbPath). Still trying.`
                    : `clawcards: can't process answers: ${lastError}. Still trying.`);
            }
        }
        // Not awaited: a turn may be admitted only after a long one ends.
        for (const p of pending.values()) {
            if (stopped)
                return; // what's left is stored for the next start
            if (p.busy || p.dueAt > now())
                continue;
            const { repeat } = p; // as it's told now: deliver() sets it for the next time
            const done = deliver(p).finally(() => inFlight.delete(p.claim));
            inFlight.set(p.claim, { done, delivery: p.delivery, repeat });
        }
    }
    function schedule() {
        if (stopped)
            return;
        timer = setTimeout(() => {
            running = tick().finally(schedule);
        }, lastError ? Math.max(deps.pollMs, 30_000) : deps.pollMs);
        timer.unref();
    }
    /**
     * Whether a message is a tap on one of our cards, or on a test card. The
     * iMessage channel may pass such a message on as if it were a text.
     */
    async function isTap(guid) {
        // After a read error the watcher has no database open for a while.
        const own = source ? undefined : await deps.open();
        const db = source ?? own;
        try {
            let row = db.find(guid);
            // The channel can be ahead of the payload being written.
            for (let i = 0; i < 10 && row?.empty; i++) {
                await sleep(200);
                row = db.find(guid);
            }
            const id = row?.card?.id;
            return typeof id === "string" && (TEST_CARD.test(id) || (isStoreKey(id) && (await deps.cards.lookup(id)) !== undefined));
        }
        finally {
            own?.close();
        }
    }
    /**
     * Starts a turn for something other than a tap (a card that didn't go). It's
     * stored first, like an answer, so a restart or a busy gateway doesn't lose
     * it. `id` tells it once. False when there's no agent to tell.
     */
    async function tell(id, notice) {
        const stored = await storeNotice(deps.deliveries, id, notice);
        if (stored?.fresh)
            pending.set(id, { claim: id, delivery: stored.delivery, repeat: false, dueAt: 0, busy: false });
        return stored !== null;
    }
    return {
        tick,
        isTap,
        tell,
        start() {
            stopped = false;
            running = tick().finally(schedule);
        },
        async stop() {
            stopped = true;
            clearTimeout(timer);
            await running;
            source?.close();
            source = undefined;
        },
    };
}
