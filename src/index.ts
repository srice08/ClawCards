// The OpenClaw plugin entry. A plain object with `register` is a valid entry
// (OpenClaw src/plugins/module-export.ts), so the plugin needs nothing from
// the `openclaw` package at runtime.

import { configSchema, parseConfig } from "./config.ts";
import type { KeyedStore, PluginApi } from "./host.ts";
import type { Delivery } from "./answers.ts";
import { openChatDb } from "./chatdb.ts";
import { createImsg, type Imsg } from "./imsg.ts";
import { DELIVERIES, POSITION, STORE, TAPS, type SentCard } from "./store.ts";
import { createToolFactory, sendingMs, TOOL_NAMES } from "./tools.ts";
import { createWatcher } from "./watcher.ts";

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
    // Opened on first use: register stays synchronous and cheap.
    let store: KeyedStore<SentCard> | undefined;
    const cards = () => (store ??= api.runtime.state.openKeyedStoreV2<SentCard>(STORE));
    let imsg: Imsg | undefined;
    api.registerTool(
      createToolFactory({
        config: parsed.ok ? parsed.config : null,
        configProblems: parsed.ok ? [] : parsed.problems,
        store: cards,
        imsg: () => {
          if (!parsed.ok) throw new Error("unreachable: tools check the config first");
          return (imsg ??= createImsg({ path: parsed.config.imsgPath, timeoutMs: parsed.config.sendTimeoutMs }));
        },
        logger: api.logger,
      }),
      { names: [...TOOL_NAMES] },
    );

    if (!parsed.ok) return;
    const { config } = parsed;
    let watcher: ReturnType<typeof createWatcher> | undefined;
    api.registerService({
      id: "clawcards-answers",
      async start() {
        await watcher?.stop();
        watcher = createWatcher({
          open: () => openChatDb(config.chatDbPath, config.balloonId),
          cards: cards(),
          deliveries: api.runtime.state.openKeyedStoreV2<Delivery>(DELIVERIES),
          position: api.runtime.state.openKeyedStoreV2<{ rowid: number }>(POSITION),
          taps: api.runtime.state.openKeyedStoreV2<{ claim: string }>(TAPS),
          events: api.runtime.system,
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
