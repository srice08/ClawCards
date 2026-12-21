// A log-only probe for "the card follows the reply" (a planned change): for a
// while after each card is sent, it logs whether the gateway's hooks carry the
// ids that change would rely on. It changes nothing: every handler returns
// undefined, and it logs only true/false and the hook's own kind, never ids,
// chats or text.
//
// What it answers, per card: did before_tool_call carry a run id, and did the
// tool's execute see the same call id; then, for each reply payload and each
// sent message in that session, is it the card's run and does its text name
// the card's code.
const WINDOW_MS = 5 * 60_000;
const MAX_LINES = 12;
const MAX_ENTRIES = 200;
/** Drops the oldest entries past the cap, and any older than the window. */
function prune(map, now) {
    for (const [k, v] of map)
        if (now - v.at > WINDOW_MS)
            map.delete(k);
    while (map.size > MAX_ENTRIES)
        map.delete(map.keys().next().value);
}
export function createProbe(logger, now = Date.now) {
    const runs = new Map();
    const watches = new Map();
    const log = (w, line) => {
        if (w.lines >= MAX_LINES)
            return;
        w.lines += 1;
        logger.info(`clawcards probe: ${line}`);
    };
    const watching = (sessionKey) => {
        if (!sessionKey)
            return null;
        const w = watches.get(sessionKey);
        if (!w || now() - w.at > WINDOW_MS)
            return null;
        return w;
    };
    const same = (w, runId) => (w.runId === null || !runId ? "unknown" : String(w.runId === runId));
    const hasCode = (w, text) => (w.code === null ? "n/a" : String(typeof text === "string" && text.includes(w.code)));
    // Diagnostics must never break a send or a reply: each method swallows its
    // own errors (an odd event, a logger that throws) and warns once.
    let warned = false;
    const safe = (f) => (...a) => {
        try {
            f(...a);
        }
        catch (e) {
            if (warned)
                return;
            warned = true;
            try {
                logger.warn(`clawcards: probe failed, ignored: ${e?.message}`);
            }
            catch {
                // nothing left to tell
            }
        }
    };
    const probe = {
        beforeToolCall(event, ctx) {
            if (event.toolName !== "clawcards_send")
                return;
            const id = event.toolCallId ?? ctx.toolCallId;
            if (!id)
                return;
            prune(runs, now());
            runs.set(id, { runId: event.runId ?? ctx.runId ?? null, at: now() });
        },
        sent(toolCallId, sessionKey, code) {
            const call = runs.get(toolCallId);
            const w = { runId: call?.runId ?? null, code, at: now(), lines: 0 };
            log(w, `card sent: execute matched before_tool_call=${call !== undefined} runId=${w.runId !== null} session=${Boolean(sessionKey)}`);
            if (!sessionKey)
                return;
            prune(watches, now());
            watches.set(sessionKey, w);
        },
        replyPayload(event, ctx) {
            const w = watching(event.sessionKey ?? ctx.sessionKey);
            if (!w)
                return;
            const runId = event.runId ?? ctx.runId;
            log(w, `reply_payload_sending kind=${event.kind ?? "none"} runId=${Boolean(runId)} sameRun=${same(w, runId)} ctxRunAgrees=${!event.runId || !ctx.runId ? "unknown" : String(event.runId === ctx.runId)} hasCode=${hasCode(w, event.payload?.text)}`);
        },
        messageSent(event, ctx) {
            const w = watching(event.sessionKey ?? ctx.sessionKey);
            if (!w)
                return;
            const runId = event.runId ?? ctx.runId;
            log(w, `message_sent success=${event.success === true} runId=${Boolean(runId)} sameRun=${same(w, runId)} eventSession=${Boolean(event.sessionKey)} hasCode=${hasCode(w, event.content)}`);
        },
    };
    return {
        beforeToolCall: safe(probe.beforeToolCall),
        sent: safe(probe.sent),
        replyPayload: safe(probe.replyPayload),
        messageSent: safe(probe.messageSent),
    };
}
