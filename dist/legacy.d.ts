import type { KeyedStore, PluginApi, SessionEvents } from "./host.ts";
/**
 * Starts a turn for an agent, or null if this gateway has no way to.
 *
 * The older way is the one OpenClaw's Slack channel used for button clicks:
 * queue an event for the session, then ask for an immediate run. The gateway
 * waits and retries while the agent is busy, but never reports how the turn
 * went. So "settled" is only a ten-minute wait, and its status is "unknown": if
 * the gateway stops within it, the answer is still open and the agent is told
 * again at the next start. After it, the watcher looks at the card instead.
 */
export declare function sessionEvents(system: PluginApi["runtime"]["system"], sleep?: (ms: number) => Promise<void>): SessionEvents | null;
export declare function openStore<T>(state: PluginApi["runtime"]["state"], options: {
    namespace: string;
    maxEntries: number;
    defaultTtlMs?: number;
}): KeyedStore<T>;
