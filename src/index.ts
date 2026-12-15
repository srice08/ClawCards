// The OpenClaw plugin entry. A plain object with `register` is a valid entry
// (OpenClaw src/plugins/module-export.ts), so the plugin needs nothing from
// the `openclaw` package at runtime.

import { configSchema, parseConfig } from "./config.ts";
import type { KeyedStore, PluginApi } from "./host.ts";
import { createImsg, type Imsg } from "./imsg.ts";
import { STORE, type SentCard } from "./store.ts";
import { createToolFactory, TOOL_NAMES } from "./tools.ts";

export const PLUGIN_ID = "clawcards";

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
    let imsg: Imsg | undefined;
    api.registerTool(
      createToolFactory({
        config: parsed.ok ? parsed.config : null,
        configProblems: parsed.ok ? [] : parsed.problems,
        store: () => (store ??= api.runtime.state.openKeyedStoreV2<SentCard>(STORE)),
        imsg: () => {
          if (!parsed.ok) throw new Error("unreachable: tools check the config first");
          return (imsg ??= createImsg({ path: parsed.config.imsgPath, timeoutMs: parsed.config.sendTimeoutMs }));
        },
        logger: api.logger,
      }),
      { names: [...TOOL_NAMES] },
    );
  },
};

export default plugin;
