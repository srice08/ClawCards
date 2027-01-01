// The OpenClaw plugin entry. A plain object with `register` is a valid entry
// (OpenClaw src/plugins/module-export.ts), so the plugin needs nothing from
// the `openclaw` package at runtime.
import { configSchema, parseConfig } from "./config.js";
import { openStore, sessionEvents } from "./legacy.js";
import { chatGuidFor, openChatDb } from "./chatdb.js";
import { createImsg } from "./imsg.js";
import { APPROVALS, DELIVERIES, POSITION, STORE, TAPS } from "./store.js";
import { createToolFactory, sendingMs, TOOL_NAMES } from "./tools.js";
import { loadPinned, pinnedNames, TEMPLATES } from "./templates.js";
import { createWatcher, storeNotice } from "./watcher.js";
import { CLAIMS, createOutbox } from "./after-reply.js";
import { doctor, report } from "./doctor.js";
export const PLUGIN_ID = "clawcards";
/** Outlives one registration: a config change registers the plugin again. */
const inFlight = new Map();
/**
 * The watcher running now, whichever registration started it: a card queued
 * under one registration can fail after the next has taken over.
 */
let listening;
const plugin = {
    id: PLUGIN_ID,
    name: "ClawCards",
    description: "Interactive cards in iMessage: send and update cards the ClawCards iPhone app draws, and read the taps.",
    configSchema,
    register(api) {
        const parsed = parseConfig(api.pluginConfig);
        // Outside the gateway (listing CLI commands, discovery) only the tools are
        // declared, and the runtime isn't touched: reading it there throws.
        const full = (api.registrationMode ?? "full") === "full";
        if (!parsed.ok && full) {
            api.logger.warn(`clawcards: not configured, so cards can't be sent: ${parsed.problems.join("; ")}`);
        }
        let events;
        const answers = () => (events ??= sessionEvents(api.runtime.system)) !== null;
        // Opened on first use: register stays synchronous and cheap.
        let store;
        const cards = () => (store ??= openStore(api.runtime.state, STORE));
        let saved;
        let claims;
        let approvals;
        const warned = new Set();
        const warnOnce = (msg) => {
            if (warned.has(msg))
                return;
            warned.add(msg);
            api.logger.warn(msg);
        };
        let imsg;
        const imsgFor = () => {
            if (!parsed.ok)
                throw new Error("unreachable: tools check the config first");
            return (imsg ??= createImsg({ path: parsed.config.imsgPath, timeoutMs: parsed.config.sendTimeoutMs }));
        };
        let watcher;
        const outbox = full
            ? createOutbox({
                config: () => (parsed.ok ? parsed.config : null),
                store: cards,
                claims: () => (claims ??= openStore(api.runtime.state, CLAIMS)),
                imsg: imsgFor,
                logger: api.logger,
                // Between two registrations nothing listens: the next start delivers it.
                tell: async (id, notice) => listening
                    ? listening.tell(id, notice)
                    : answers() && (await storeNotice(openStore(api.runtime.state, DELIVERIES), id, notice)) !== null,
            })
            : undefined;
        api.registerTool(createToolFactory({
            config: parsed.ok ? parsed.config : null,
            configProblems: parsed.ok ? [] : parsed.problems,
            store: cards,
            templates: () => (saved ??= openStore(api.runtime.state, TEMPLATES)),
            pinned: () => loadPinned(parsed.ok ? parsed.config.pinnedTemplates : [], warnOnce),
            reserved: () => pinnedNames(parsed.ok ? parsed.config.pinnedTemplates : []),
            imsg: imsgFor,
            chatGuid: (rowid) => {
                if (!parsed.ok)
                    throw new Error("unreachable: tools check the config first");
                return chatGuidFor(parsed.config.chatDbPath, rowid);
            },
            logger: api.logger,
            answers,
            inFlight,
            approvals: () => (approvals ??= openStore(api.runtime.state, APPROVALS)),
            ...(outbox ? { outbox } : {}),
        }), { names: [...TOOL_NAMES] });
        const about = "Interactive iMessage cards";
        api.registerCli?.(({ program, config }) => {
            program.command(PLUGIN_ID).description(about)
                .command("doctor").description("Check that this Mac can send cards and read the answers")
                .action(async () => {
                const checks = await doctor(config.plugins?.entries?.[PLUGIN_ID]?.config ?? api.pluginConfig);
                console.log(report(checks));
                if (checks.some((c) => !c.ok))
                    process.exitCode = 1;
            });
        }, { descriptors: [{ name: PLUGIN_ID, description: about, hasSubcommands: true }] });
        if (!full || !parsed.ok)
            return;
        const { config } = parsed;
        // The card after the reply (after-reply.ts). Each handler returns nothing,
        // so no delivery changes; a gateway that refuses a hook still sends cards
        // the old way (a tool call with no run queues nothing).
        const hook = (name, add) => {
            try {
                add();
                return true;
            }
            catch (e) {
                api.logger.warn(`clawcards: hook ${name} not registered, so cards go before the reply: ${e.message}`);
                return false;
            }
        };
        const safe = (f) => (...a) => {
            try {
                f(...a);
            }
            catch (e) {
                api.logger.warn(`clawcards: after-reply hook failed, ignored: ${e.message}`);
            }
            return undefined;
        };
        // before_tool_call last, and only if both others took: a run id with no
        // way to arm or send would queue cards that never go.
        const replyHooked = hook("reply_payload_sending", () => api.on("reply_payload_sending", safe((e, c) => outbox.replyPayload(e, c))));
        const sentHooked = hook("message_sent", () => api.on("message_sent", safe((e, c) => outbox.messageSent(e, c))));
        if (replyHooked && sentHooked)
            hook("before_tool_call", () => api.on("before_tool_call", safe((e, c) => outbox.beforeToolCall(e, c))));
        let sweeper;
        const quiet = async () => {
            const old = watcher;
            watcher = undefined;
            if (listening === old)
                listening = undefined;
            await old?.stop();
        };
        api.registerService({
            id: "clawcards-answers",
            async start() {
                await quiet();
                clearInterval(sweeper);
                sweeper = setInterval(() => void outbox.sweep().catch((e) => api.logger.warn(`clawcards: sweep failed: ${e.message}`)), 60_000);
                sweeper.unref?.();
                const ev = (events ??= sessionEvents(api.runtime.system));
                if (!ev) {
                    api.logger.error("clawcards: this OpenClaw version can't wake an agent from a plugin, so answers to cards won't be read; use 2026.10.4 or later");
                    return;
                }
                watcher = createWatcher({
                    open: () => openChatDb(config.chatDbPath, config.balloonId),
                    cards: cards(),
                    deliveries: openStore(api.runtime.state, DELIVERIES),
                    position: openStore(api.runtime.state, POSITION),
                    taps: openStore(api.runtime.state, TAPS),
                    events: ev,
                    owners: config.owners,
                    logger: api.logger,
                    pollMs: config.pollMs,
                    sendingMs: sendingMs(config),
                    inFlight,
                });
                listening = watcher;
                watcher.start();
            },
            async stop() {
                clearInterval(sweeper);
                sweeper = undefined;
                await quiet();
            },
        });
        // A tap's text is empty or only placeholder characters (U+FFFC, U+FFFD),
        // and OpenClaw drops only the empty ones. The rest would start a turn
        // about nothing, beside the one the watcher starts.
        api.on("before_dispatch", async ({ messageId, content, channel }) => {
            if (channel !== "imessage" || !messageId || /[^\s\uFFFC\uFFFD]/.test(content))
                return undefined;
            try {
                return (await watcher?.isTap(messageId)) ? { handled: true } : undefined;
            }
            catch {
                return undefined; // when in doubt, the message goes through
            }
        });
    },
};
export default plugin;
