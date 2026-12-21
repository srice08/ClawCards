// The OpenClaw plugin entry. A plain object with `register` is a valid entry
// (OpenClaw src/plugins/module-export.ts), so the plugin needs nothing from
// the `openclaw` package at runtime.

import { configSchema, parseConfig } from "./config.ts";
import type { KeyedStore, PluginApi } from "./host.ts";
import { openStore, sessionEvents } from "./legacy.ts";
import type { Delivery } from "./answers.ts";
import { chatGuidFor, openChatDb } from "./chatdb.ts";
import { createImsg, type Imsg } from "./imsg.ts";
import { DELIVERIES, POSITION, STORE, TAPS, type SentCard } from "./store.ts";
import { createToolFactory, sendingMs, TOOL_NAMES } from "./tools.ts";
import { loadPinned, pinnedNames, TEMPLATES, type Template } from "./templates.ts";
import { createWatcher } from "./watcher.ts";
import { createProbe } from "./probe.ts";

export const PLUGIN_ID = "clawcards";

/** Outlives one registration: a config change registers the plugin again. */
const inFlight = new Map<string, Promise<void>>();

const plugin = {
  id: PLUGIN_ID,
  name: "ClawCards",
  description: "Interactive cards in iMessage: send and update cards the ClawCards iPhone app draws, and read the taps.",
  configSchema,
  register(api: PluginApi) {
    const parsed = parseConfig(api.pluginConfig);
    if (!parsed.ok) {
      api.logger.warn(`clawcards: not configured, so cards can't be sent: ${parsed.problems.join("; ")}`);
    }
    const events = sessionEvents(api.runtime.system);
    // Opened on first use: register stays synchronous and cheap.
    let store: KeyedStore<SentCard> | undefined;
    const cards = () => (store ??= openStore<SentCard>(api.runtime.state, STORE));
    let saved: KeyedStore<Template> | undefined;
    const warned = new Set<string>();
    const warnOnce = (msg: string) => {
      if (warned.has(msg)) return;
      warned.add(msg);
      api.logger.warn(msg);
    };
    let imsg: Imsg | undefined;
    const probe = createProbe(api.logger);
    api.registerTool(
      createToolFactory({
        config: parsed.ok ? parsed.config : null,
        configProblems: parsed.ok ? [] : parsed.problems,
        store: cards,
        templates: () => (saved ??= openStore<Template>(api.runtime.state, TEMPLATES)),
        pinned: () => loadPinned(parsed.ok ? parsed.config.pinnedTemplates : [], warnOnce),
        reserved: () => pinnedNames(parsed.ok ? parsed.config.pinnedTemplates : []),
        imsg: () => {
          if (!parsed.ok) throw new Error("unreachable: tools check the config first");
          return (imsg ??= createImsg({ path: parsed.config.imsgPath, timeoutMs: parsed.config.sendTimeoutMs }));
        },
        chatGuid: (rowid) => {
          if (!parsed.ok) throw new Error("unreachable: tools check the config first");
          return chatGuidFor(parsed.config.chatDbPath, rowid);
        },
        logger: api.logger,
        answers: events !== null,
        probe,
      }),
      { names: [...TOOL_NAMES] },
    );

    // Log-only (probe.ts): each handler returns undefined, so nothing changes.
    // A gateway that doesn't know a hook may refuse it; the plugin works without.
    const observe = (hook: string, add: () => void) => {
      try {
        add();
      } catch (e) {
        api.logger.warn(`clawcards: probe hook ${hook} not registered: ${(e as Error).message}`);
      }
    };
    observe("before_tool_call", () => api.on("before_tool_call", (event, ctx) => { probe.beforeToolCall(event, ctx); return undefined; }));
    observe("reply_payload_sending", () => api.on("reply_payload_sending", (event, ctx) => { probe.replyPayload(event, ctx); return undefined; }));
    observe("message_sent", () => api.on("message_sent", (event, ctx) => { probe.messageSent(event, ctx); }));

    if (!parsed.ok) return;
    const { config } = parsed;
    if (!events) {
      api.logger.error("clawcards: this OpenClaw version can't wake an agent from a plugin, so answers to cards won't be read; use 2026.10.4 or later");
      return;
    }
    let watcher: ReturnType<typeof createWatcher> | undefined;
    api.registerService({
      id: "clawcards-answers",
      async start() {
        await watcher?.stop();
        watcher = createWatcher({
          open: () => openChatDb(config.chatDbPath, config.balloonId),
          cards: cards(),
          deliveries: openStore<Delivery>(api.runtime.state, DELIVERIES),
          position: openStore<{ rowid: number }>(api.runtime.state, POSITION),
          taps: openStore<{ claim: string }>(api.runtime.state, TAPS),
          events,
          owners: config.owners,
          logger: api.logger,
          pollMs: config.pollMs,
          sendingMs: sendingMs(config),
          inFlight,
        });
        watcher.start();
      },
      async stop() {
        await watcher?.stop();
        watcher = undefined;
      },
    });

    // A tap's text is empty or only placeholder characters (U+FFFC, U+FFFD),
    // and OpenClaw drops only the empty ones. The rest would start a turn
    // about nothing, beside the one the watcher starts.
    api.on("before_dispatch", async ({ messageId, content, channel }) => {
      if (channel !== "imessage" || !messageId || /[^\s\uFFFC\uFFFD]/.test(content)) return undefined;
      try {
        return (await watcher?.isTap(messageId)) ? { handled: true } : undefined;
      } catch {
        return undefined; // when in doubt, the message goes through
      }
    });
  },
};

export default plugin;
